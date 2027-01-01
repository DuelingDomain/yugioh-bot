import { NextResponse } from "next/server";
import { createRemoteDuelService, TournamentRemoteError } from "@yugidraft/shared/services";
import { remoteActionSchema, remoteAssert, remoteBestOfSchema, type RemoteTable, type RemoteRoom, type RemoteRevealedHand, type RemoteFirstPlayerMode, RemoteDuelError, type SeatCount } from "@yugidraft/shared/remote";
import { isRemoteDuelAccount } from "@yugidraft/shared/access/remote-duel-users";
import { isOwnerUser, phoneCameraAllowed } from "@yugidraft/shared/access/owner-access";
import { signedTransport } from "@yugidraft/shared/internal-auth";
import { errorResponseBody, log } from "@yugidraft/shared/observability";
import { requireWebAccess } from "./web-access";
import { getDb } from "./db";
import { broadcaster } from "./notify";
import { assertReadyCamera, assertStartCameras, forgetCamera } from "./remote/camera-gate";
import { NO_CAMERA_ENABLED } from "@/components/remote/ui/hidden-controls";
import { readSmallJsonObject } from "./read-small-body";

export const remoteDuelsEnabled = () => process.env.REMOTE_DUELS === "1";
export { REMOTE_TABLE_TALK } from "./remote/table-talk";
let warnedInvalidMaxLiveRooms = false;
/** REMOTE_MAX_LIVE_ROOMS: how many multi-seat rooms may be live, for the slow rollout. Unset, empty, 0 or invalid = no cap; an invalid value logs one warning. */
export const remoteMaxLiveRooms = () => {
  const value = process.env.REMOTE_MAX_LIVE_ROOMS?.trim();
  if (!value) return undefined;
  if (!/^\d+$/.test(value)) {
    if (!warnedInvalidMaxLiveRooms) log("warn", "REMOTE_MAX_LIVE_ROOMS is not a whole number, so remote rooms have no cap", { value });
    warnedInvalidMaxLiveRooms = true;
    return undefined;
  }
  return Number(value) || undefined;
};
export const remoteDuelsEnabledFor = (userId: number) => remoteDuelsEnabled() && isRemoteDuelAccount(getDb(), userId);
const listed = (value: string | undefined, userId: number) => Number.isSafeInteger(userId) && userId > 0 &&
  (value ?? "").split(",").some(part => part.trim() === String(userId));
/** Server runtime switches; unlike REMOTE_DUELS_USERS, neither list accepts a wildcard. */
export const remoteVoiceEnabledFor = (userId: number) => remoteDuelsEnabledFor(userId) && listed(process.env.REMOTE_VOICE_USERS, userId);
export const remoteVoiceDiagnosticsEnabledFor = (userId: number) => remoteVoiceEnabledFor(userId) && listed(process.env.REMOTE_VOICE_DIAGNOSTICS_USERS, userId);
export const remoteUnsureNamesEnabledFor = (userId:number) => remoteDuelsEnabledFor(userId) && listed(process.env.REMOTE_UNSURE_NAMES_USERS,userId);
export function remoteHybridEnabledFor(userId: number): boolean {
  const list = process.env.REMOTE_HYBRID_USER_IDS;
  // Unset: every Remote Duels user may pick Hybrid (Remote Duels access is checked first).
  return list === undefined ? true : listed(list, userId);
}
export function remoteRoomForViewer<T extends RemoteTable & { mySeat?: number; spectator?: boolean }>(room: T, userId: number) {
  const voiceEnabled = room.mySeat !== undefined && room.mySeat >= 0 && !room.spectator && remoteVoiceEnabledFor(userId);
  // Diagnostic clips: an owner-listed account at its own seat only (see the dev-clip route, which checks the same).
  const devClip = room.mySeat !== undefined && room.mySeat >= 0 && !room.spectator && isOwnerUser(userId);
  const phoneAllowed = room.mySeat !== undefined && room.mySeat >= 0 && !room.spectator && phoneCameraAllowed(userId);
  // A watching owner keeps the chosen playmat overlay; a seated one already has `devClip`.
  const skinOwner = !!room.spectator && isOwnerUser(userId);
  return { ...room, ...(devClip ? { devClip } : {}), ...(skinOwner ? { skinOwner } : {}), ...(phoneAllowed ? { phoneCameraAllowed: true } : {}), unsureNamesEnabled:room.mySeat!==undefined&&room.mySeat>=0&&!room.spectator&&remoteUnsureNamesEnabledFor(userId), voiceEnabled, voiceDiagnosticsEnabled: voiceEnabled && remoteVoiceDiagnosticsEnabledFor(userId) };
}
/** For pages and files that have no actor yet: the signed-in viewer, against the switch and the rollout list. */
export async function remoteDuelViewerId(): Promise<number | null> {
  if (!remoteDuelsEnabled()) return null;
  const access = await requireWebAccess();
  return access.ok && isRemoteDuelAccount(getDb(), access.userId, access.source) ? access.userId : null;
}
export async function remoteDuelsForViewer() {
  return (await remoteDuelViewerId()) !== null;
}
export function remoteJson(value: unknown, status = 200) {
  return NextResponse.json(value, { status, headers: { "cache-control": "private, no-store", "x-remote-server-time": String(Date.now()) } });
}
export async function requireRemoteActor() {
  if (!remoteDuelsEnabled()) return { ok: false as const, response: remoteJson({ error: "Not found" }, 404) };
  const access = await requireWebAccess();
  if (!access.ok) { access.response.headers.set("cache-control", "private, no-store"); return access; }
  if (!isRemoteDuelAccount(getDb(), access.userId, access.source)) return { ok: false as const, response: remoteJson({ error: "Not found" }, 404) };
  const guildId = process.env.DISCORD_GUILD_ID;
  if (!guildId) return { ok: false as const, response: remoteJson({ error: "Guild is not configured" }, 500) };
  // A DuelCam Activity session never gets owner powers, even for an owner-listed user (private tables, all tables, others' replays, developer tools).
  return { ok: true as const, userId: access.userId, displayName: access.userName, discordUserId: access.discordUserId, guildId, source: access.source,
    remote: createRemoteDuelService(getDb(), { openingRoll: process.env.REMOTE_OPENING_ROLL !== "0", actorOwnerPowers: access.source !== "discord_activity" }) };
}
export function remoteError(error: unknown) {
  if (error instanceof TournamentRemoteError) return remoteJson({ error: error.message, code: error.code,
    ...(error.entrants ? { entrants: error.entrants } : {}) }, error.status);
  if (error instanceof RemoteDuelError) return remoteJson({ error: error.message, code: error.code }, error.status);
  const { body, status } = errorResponseBody(error, { tags: { operation: "remote-api" } });
  return remoteJson(body, status);
}
export async function remoteBody(request: Request, keys: string[]) {
  const body = await readSmallJsonObject(request, 8192);
  remoteAssert(body && Object.keys(body).every(key => keys.includes(key)), "Invalid JSON object or unexpected fields");
  return body;
}
/** Commit first; publish only a signed guild/slug reference, never client-supplied state. */
export async function notifyRemoteChange(slug: string, guildId: string) {
  const url = process.env.WS_INTERNAL_URL; const secret = process.env.WS_INTERNAL_SECRET;
  if (!url || !secret) return;
  const result = await signedTransport({ url, secret, purpose: "ws-broadcast", timeoutMs: 2000 })
    .post("/internal/remote/changed", JSON.stringify({ slug, guildId }));
  if (!result.ok) log("warn", "Remote broadcast unavailable", { status: result.status });
}
export type RemoteRouteContext = { params: Promise<{ slug: string }> };
/** A tab id is a short token the page makes up; anything else is ignored. */
export const remoteTabId = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : undefined;

/** Seats that saved "No camera". Read only while that choice is offered; it counts for nothing else. */
export async function manualSeats(slug: string, guildId: string): Promise<number[]> {
  if (!NO_CAMERA_ENABLED) return [];
  const { cameraModes } = await import("./remote/phone-server");
  const { cameraSeats } = await import("./remote/camera-gate");
  return cameraModes({ slug, seats: cameraSeats(slug, guildId) } as unknown as RemoteRoom).filter(item => item.mode === "manual").map(item => item.seat);
}
export async function remoteMutation(request: Request, context: RemoteRouteContext, operation: "seat" | "leave" | "close" | "ready" | "start" | "actions" | "deck" | "format" | "activity" | "rematch" | "lobby" | "transfer-host") {
  const started=performance.now(),timings:string[]=[];
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    const keys = { rematch: ["answer"], lobby: [], seat: ["seat"], "transfer-host": ["seat"], leave: ["watch", "tab"], close: [], activity: [], ready: ["ready"], start: [], actions: ["baseSeq", "action"], deck: ["savedDeckId", "seat"], format: ["format", "bestOf", "rules", "showCardsSetFromDeck", "revealedHand", "firstPlayer", "matchTimeMinutes"] };
    // Empty bodies are accepted for the bodyless operations.
    const body: Record<string, unknown> = operation === "close" || operation === "start" || operation === "activity" || operation === "lobby" ? {}
      : operation === "leave" ? await readSmallJsonObject(request, 8192) ?? {} : await remoteBody(request, keys[operation]);
    if (operation === "leave") remoteAssert(Object.keys(body).every(key => keys.leave.includes(key)), "Invalid JSON object or unexpected fields");
    // If startup could not bring the phone triggers up to date, they are brought up before this write.
    (await import("./remote/phone-server")).retryPhoneSchema();
    // A website session at a DuelCam voice-channel table: its Activity check-ins stop counting (no stale seat release).
    if (actor.source !== "discord_activity") actor.remote.seenFromWebsite(slug, actor.guildId, actor.userId);
    let result;
    switch (operation) {
      case "format": {
        remoteAssert(body.format === undefined || typeof body.format === "string", "Choose a format");
        const bestOf = remoteBestOfSchema.optional().safeParse(body.bestOf);
        remoteAssert(bestOf.success, "Match bestOf must be 1 or 3");
        remoteAssert(body.revealedHand === undefined || body.revealedHand === 'until-played' || body.revealedHand === 'one-turn', 'Invalid revealed hand setting');
        remoteAssert(body.firstPlayer === undefined || body.firstPlayer === "dice" || body.firstPlayer === "own", "Invalid first player setting");
        remoteAssert(body.showCardsSetFromDeck === undefined || typeof body.showCardsSetFromDeck === "boolean", "Invalid Deck publicity setting");
        result = actor.remote.configure(slug, actor.guildId, actor.userId, { format: body.format, bestOf: bestOf.data, rules: body.rules, showCardsSetFromDeck: body.showCardsSetFromDeck as boolean | undefined, revealedHand: body.revealedHand as RemoteRevealedHand | undefined, firstPlayer: body.firstPlayer as RemoteFirstPlayerMode | undefined, matchTimeMinutes: body.matchTimeMinutes }); break;
      }
      case "deck":
        remoteAssert(body.savedDeckId === null || (typeof body.savedDeckId === "number" && Number.isSafeInteger(body.savedDeckId) && body.savedDeckId > 0), "Invalid saved deck");
        remoteAssert(body.seat === undefined || (typeof body.seat === "number" && Number.isInteger(body.seat) && body.seat >= 0 && body.seat <= 3), "Invalid seat");
        result = actor.remote.selectDeck(slug, actor.guildId, actor.userId, { savedDeckId: body.savedDeckId as number | null, seat: body.seat as number | undefined }); break;
      case "seat":
        forgetCamera(slug, actor.userId);
        remoteAssert(body.seat === undefined || (typeof body.seat === "number" && Number.isInteger(body.seat) && body.seat >= 0 && body.seat <= 3), "Invalid seat");
        result = actor.remote.join(slug, actor.guildId, actor.userId, actor.displayName, body.seat as number | undefined); break;
      case "transfer-host":
        remoteAssert(typeof body.seat === "number" && Number.isInteger(body.seat) && body.seat >= 0 && body.seat <= 3, "Invalid seat");
        result = actor.remote.transferHost(slug, actor.guildId, actor.userId, body.seat as number); break;
      case "rematch":
        remoteAssert(body.answer === "request" || body.answer === "accept" || body.answer === "decline", "Invalid rematch answer");
        result = actor.remote.rematch(slug, actor.guildId, actor.userId, body.answer); break;
      case "lobby": result = actor.remote.returnToLobby(slug, actor.guildId, actor.userId); break;
      // `watch` (Spectate): the seat and the spectator slot change together, or neither does.
      case "leave": {
        const handover = actor.source === "discord_activity";
        result = body.watch === true ? actor.remote.leaveToWatch(slug, actor.guildId, actor.userId, Date.now(), { handover, tab: remoteTabId(body.tab) })
          : actor.remote.leave(slug, actor.guildId, actor.userId, Date.now(), { handover });
        forgetCamera(slug, actor.userId); break;
      }
      // The host ends the lobby table: no handover, also in a voice channel.
      case "close": result = actor.remote.leave(slug, actor.guildId, actor.userId, Date.now(), { hostOnly: true }); break;
      // Presence only: nothing changed for other viewers, so skip the phone cleanup and the broadcast.
      case "activity": return remoteJson(actor.remote.touch(slug, actor.guildId, actor.userId));
      case "ready": remoteAssert(typeof body.ready === "boolean", "Invalid readiness");
        if (body.ready) assertReadyCamera(slug, actor.guildId, actor.userId, await manualSeats(slug, actor.guildId));
        result = actor.remote.ready(slug, actor.guildId, actor.userId, body.ready); break;
      // A rematch starts inside the service, not here: a running match is never held back by a camera.
      case "start": assertStartCameras(slug, actor.guildId, actor.userId, await manualSeats(slug, actor.guildId));
        result = actor.remote.start(slug, actor.guildId, actor.userId); break;
      case "actions": {
        const action = remoteActionSchema.safeParse(body.action); remoteAssert(action.success, "Invalid action");
        remoteAssert(typeof body.baseSeq === "number" && Number.isSafeInteger(body.baseSeq) && body.baseSeq >= 0, "Invalid base sequence");
        const tentative=action.data.type==='twin.place'?action.data.card.nameCandidates:action.data.type==='card.identified'?action.data.nameCandidates:action.data.type==='cards.identified'?action.data.cards.find(c=>c.nameCandidates)?.nameCandidates:undefined;
        remoteAssert(!tentative||remoteUnsureNamesEnabledFor(actor.userId),'Unsure names are not enabled',403);
        const commitAt=performance.now();
        result = actor.remote.act(slug, actor.guildId, actor.userId, { baseSeq: body.baseSeq, action: action.data,postStartedAt:started,onTiming:(stage,ms)=>timings.push(`remote-${stage};dur=${ms.toFixed(2)}`) });
        timings.push(`remote-commit;dur=${(performance.now()-commitAt).toFixed(2)}`);break;
      }
    }
    // The player asked for this next table themselves: a phone that waits may follow there. A Rematch vote counts by itself.
    const askedFor = operation === "seat" ? slug : operation === "lobby" && "rematch" in result ? result.rematch?.slug : undefined;
    if (askedFor) {
      const { markPhoneReturn } = await import("./remote/phone-server");
      // The action is committed: a phone problem never turns it into an error.
      try { markPhoneReturn(askedFor, actor.userId); } catch { log("warn", "Phone follow mark skipped", { slug }); }
    }
    // Quit match ends the camera at once, also while the others play on.
    if (operation === "actions" && (body.action as { type?: unknown } | undefined)?.type === "player.leave") {
      const { removeQuitPhones } = await import("./remote/phone-server");
      await removeQuitPhones(slug, actor.userId).catch(() => log("warn", "Phone participant cleanup pending", { slug }));
    }
    if (operation === "actions" && result.tournamentMatchId && (result.status === "ended" || (body.action as {type?:string})?.type === "undo")) {
      const linked=getDb().prepare(`select t.web_slug from tournaments t join tournament_matches tm on tm.tournament_id=t.id
        where tm.id=? and t.guild_id=?`).get(result.tournamentMatchId,actor.guildId) as {web_slug:string|null}|undefined;
      if (linked?.web_slug) void broadcaster.tournament({kind:"match-updated",slug:linked.web_slug});
    }
    // SQLite phone triggers revoke capabilities in the same transaction as leave/end.
    // Retry durable SFU cleanup here; failures do not roll back an accepted game action.
    const { cleanupPhones } = await import("./remote/phone-server");
    await cleanupPhones(slug).catch(() => log("warn", "Phone participant cleanup pending", { slug }));
    // The action is committed and the reply carries the room. A board action does not wait for the ws round trip (up to 2 s when ws is slow):
    // the caller's serial queue sends the next write only after this reply, so waiting here delayed every write behind it. Other viewers get the broadcast as before.
    const publishAt=performance.now();
    if(operation==="actions")void notifyRemoteChange(slug, actor.guildId).catch(error=>log("warn","Remote broadcast failed",{error:error instanceof Error?error.message:String(error)}));
    else await notifyRemoteChange(slug, actor.guildId);
    timings.push(`remote-publish;dur=${(performance.now()-publishAt).toFixed(2)}`,`remote-route;dur=${(performance.now()-started).toFixed(2)}`);
    const response=remoteJson(remoteRoomForViewer(result, actor.userId));response.headers.set('server-timing',timings.join(', '));return response;
  } catch (error) { return remoteError(error); }
}
/** `solo`: one seat is only for the solo practice table. */
export function remoteSeatCount(value: unknown, solo = false): SeatCount {
  remoteAssert(value === 2 || value === 3 || value === 4 || (solo && value === 1), "Seat count must be 2, 3 or 4"); return value;
}
