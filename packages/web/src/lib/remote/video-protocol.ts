import { remoteDataMessageSchema, type RemoteDataMessage } from "@yugidraft/shared/remote";

export type RecognitionRequest = Extract<RemoteDataMessage, { type: "recognition.request" }>;
export type RecognitionResult = Extract<RemoteDataMessage, { type: "recognition.result" }>;
/** What the feed owner's reader says about one click: the guesses plus how sure it was. */
export type RecognitionAnswer = Pick<RecognitionResult, "candidates" | "tier" | "faceDown" | "covered">;
export const NO_ANSWER: RecognitionAnswer = { candidates: [], tier: "low match", faceDown: false, covered: false };
export type VideoMember = { seat: number; userId: number | null };
export const RECOGNITION_TOPIC = "remote.recognition.v1";
export const PENDING_TOPIC = "remote.recognition.pending.v1";
/** A spectator asks the feed owner to read a card, and the owner answers that spectator only. Data only: the spectator token has no track rights. */
export const SPECTATOR_READ_TOPIC = "remote.recognition.watch.v1";
/** The identity the token route gives a spectator. Only the SFU sets the sender identity of a data packet, so this is trusted like a seat. */
export const isSpectatorIdentity = (identity: string | undefined): identity is string => !!identity && /^remote-spectator-\d{1,12}$/.test(identity);

/** Metadata is signed by the token route; canUpdateOwnMetadata is disabled. */
export function participantSeat(identity: string, metadata: string | undefined, guildId: string, tableId: string, members: VideoMember[]) {
  try {
    const value = JSON.parse(metadata ?? "");
    if (value.guildId === guildId && value.tableId === tableId && identity === `remote-user-${value.userId}` &&
      members.some(member => member.seat === value.seat && member.userId === value.userId && member.userId !== null)) return value.seat as number;
  } catch { /* Untrusted/missing metadata never identifies a seat. */ }
  return undefined;
}

/** A reader can return a guess with no catalog id (cardId 0) or an odd score. Those guesses are dropped, so a bad answer becomes "no answer" and never fails the video hub. */
export function recognitionResult(requestId: string, answer: RecognitionAnswer): RecognitionResult {
  const candidates = answer.candidates
    .filter(c => Number.isInteger(c.cardId) && c.cardId > 0 && c.cardId <= 0xffffffff)
    .map(c => ({ ...c, name: (c.name || `Card ${c.cardId}`).slice(0, 200), score: Number.isFinite(c.score) ? Math.min(1, Math.max(0, c.score)) : 0 }))
    .slice(0, 5);
  const checked = remoteDataMessageSchema.safeParse({ type: "recognition.result", requestId, ...answer, candidates });
  return (checked.success ? checked.data : remoteDataMessageSchema.parse({ type: "recognition.result", requestId, ...NO_ANSWER })) as RecognitionResult;
}

export class FrameHealth {
  constructor(private lastFrame: number) {}
  frame(now: number) { this.lastFrame = now; }
  frozen(now: number) { return now - this.lastFrame >= 3000; }
}

/** No pixel comparison: an unmoving physical board still produces healthy video frames. */
export function watchVideoFrames(video: HTMLVideoElement, update: (frozen: boolean) => void) {
  const health = new FrameHealth(performance.now());
  let closed = false; let frameId: number | undefined; let frames = 0;
  const hasFrameCallback = typeof video.requestVideoFrameCallback === "function";
  function frame() {
    if (closed) return;
    health.frame(performance.now()); frameId = video.requestVideoFrameCallback(frame);
  }
  if (hasFrameCallback) frameId = video.requestVideoFrameCallback(frame);
  const timer = setInterval(() => {
    if (!hasFrameCallback) {
      const count = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0;
      if (count > frames) { frames = count; health.frame(performance.now()); }
    }
    // A hidden tab is not judged: a browser can stop decoding there, and the picture is not stalled.
    if (typeof document !== "undefined" && document.hidden) health.frame(performance.now());
    update(health.frozen(performance.now()));
  }, 250);
  return () => { closed = true; clearInterval(timer); if (frameId !== undefined) video.cancelVideoFrameCallback(frameId); };
}

type Send = (message: RemoteDataMessage, destination?: number, announcement?: boolean) => Promise<void>;
/** Bounded, ephemeral correlation. The SFU binds senders; the server action route owns persistence. */
export class RecognitionChannel {
  private pending = new Map<string, { owner: number; requester: number; at: number; started?: boolean }>();
  private lastAccepted = new Map<number, number>();
  private closed = false;
  constructor(private seat: number, private send: Send,
    private recognize: (request: RecognitionRequest) => Promise<RecognitionAnswer>,
    private onResult: (result: RecognitionResult, fromSeat: number) => void,
    private now = () => Date.now(),
    private lifetime = (_owner: number) => 10_000) {}
  private prune() { for (const [id, value] of this.pending) if (this.now() - value.at > this.lifetime(value.owner)) this.pending.delete(id); }
  announce(from: number, requestId: string, owner: number) {
    this.prune();
    const parsed = remoteDataMessageSchema.safeParse({ type: "recognition.request", requestId, feedOwnerSeat: owner, x: 0, y: 0 });
    if (this.closed || !parsed.success || this.pending.has(requestId) || this.pending.size >= 128) return;
    if (this.now() - (this.lastAccepted.get(from) ?? -Infinity) < 100) return;
    this.pending.set(requestId, { owner, requester: from, at: this.now() });
    this.lastAccepted.set(from, this.now());
  }
  async request(owner: number, x: number, y: number, requestId = crypto.randomUUID(), force=false) {
    const message = remoteDataMessageSchema.parse({ type: "recognition.request", feedOwnerSeat: owner, x, y, requestId,...(force?{force:true}:{}) }) as RecognitionRequest;
    this.announce(this.seat, requestId, owner);
    if (!this.pending.has(requestId)) throw new Error("Wait before requesting another card");
    // Observers see only correlation IDs/owner, never the click coordinates.
    await this.send(message, undefined, true);
    if (owner === this.seat) await this.receive(this.seat, message);
    else await this.send(message, owner);
    return requestId;
  }
  async receive(from: number, input: unknown) {
    this.prune();
    if (this.closed) return;
    const parsed = remoteDataMessageSchema.safeParse(input); if (!parsed.success) return;
    const message = parsed.data;
    if (message.type === "recognition.request") {
      if (message.feedOwnerSeat !== this.seat) return;
      if (!this.pending.has(message.requestId)) this.announce(from, message.requestId, this.seat);
      const pending = this.pending.get(message.requestId);
      if (!pending || pending.owner !== this.seat || pending.requester !== from || pending.started) return;
      pending.started = true;
      let answer: RecognitionAnswer;
      try { answer = await this.recognize(message); } catch { answer = NO_ANSWER; }
      if (this.closed || this.now() - pending.at > this.lifetime(pending.owner)) return;
      const result = recognitionResult(message.requestId, answer);
      await this.send(result);
      await this.receive(this.seat, result);
    } else {
      const pending = this.pending.get(message.requestId);
      if (!pending || pending.owner !== from) return;
      this.pending.delete(message.requestId); this.onResult(message, from);
    }
  }
  close() { this.closed = true; this.pending.clear(); this.lastAccepted.clear(); }
}

/** Spectator limits on the owner's reader: one request per spectator per second, one read at a time, and a cap for all spectators together. */
export const SPECTATOR_READ_GAP_MS = 1000;
const SPECTATOR_READS_PER_WINDOW = 2, SPECTATOR_WINDOW_MS = 10_000;
/**
 * The feed owner's side of a spectator read. It answers the sender of the request (the SFU-bound identity), never the room, and only for
 * this owner's own feed. A spectator cannot make the owner publish anything but a read result: the same answer a seated player gets.
 */
export class SpectatorReadResponder {
  private last = new Map<string, number>();
  private recent: number[] = [];
  private busy = false;
  private closed = false;
  constructor(private seat: number, private send: (result: RecognitionResult, identity: string) => Promise<void>,
    private recognize: (request: RecognitionRequest) => Promise<RecognitionAnswer>, private ownerBusy: () => boolean = () => false, private now = () => Date.now()) {}
  async receive(identity: string | undefined, input: unknown) {
    if (this.closed) return;
    // The SFU hides a hidden spectator from the other clients, so its identity can be empty here. The request then names it.
    // A claimed name can only steer the answer to another spectator or share the global limit: it never reaches a seated player.
    const body = input && typeof input === "object" ? input as { from?: unknown; request?: unknown } : {};
    const sender = identity || (typeof body.from === "string" ? body.from : undefined);
    if (!isSpectatorIdentity(sender)) return;
    identity = sender;
    const parsed = remoteDataMessageSchema.safeParse(body.request);
    if (!parsed.success || parsed.data.type !== "recognition.request" || parsed.data.feedOwnerSeat !== this.seat) return;
    const now = this.now();
    this.recent = this.recent.filter(at => now - at < SPECTATOR_WINDOW_MS);
    for (const [name, at] of this.last) if (now - at >= SPECTATOR_WINDOW_MS) this.last.delete(name);
    // The owner always comes first: a spectator read never starts while the owner has any read in progress or queued.
    if (this.ownerBusy()) return;
    if (this.busy || now - (this.last.get(identity) ?? -Infinity) < SPECTATOR_READ_GAP_MS || this.recent.length >= SPECTATOR_READS_PER_WINDOW) return;
    this.last.set(identity, now); this.recent.push(now); this.busy = true;
    // `force` skips the owner's cache: only a seated player may ask for that.
    const request: RecognitionRequest = { ...parsed.data, force: false };
    let answer: RecognitionAnswer;
    try { answer = await this.recognize(request); } catch { answer = NO_ANSWER; } finally { this.busy = false; }
    if (this.closed) return;
    await this.send(recognitionResult(request.requestId, answer), identity);
  }
  close() { this.closed = true; this.last.clear(); this.recent = []; }
}

export const RESCAN_TOPIC = "remote.rescan.v1";
/** One Rescan request per requester seat per this long, checked by both sides. */
export const RESCAN_EVERY_MS = 15_000;
/** What the other client did: ran a Scan field, Auto-detect is off, a scan already runs (busy), or it waits on its player (paused: the sync hold, calibration or a tournament table). */
export type RescanReply = "started" | "off" | "busy" | "paused";
/** How the other side answered. `limited`/`unavailable` come from the requester's own checks or the reply. */
export type RescanResult = RescanReply | "limited" | "unavailable";
const RESCAN_REPLIES = ["started", "off", "busy", "paused", "limited"];
type RescanMessage = { type: "rescan.request"; id: string } | { type: "rescan.reply"; id: string; result: RescanReply | "limited" };
function rescanMessage(value: unknown): RescanMessage | undefined {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || typeof v.id !== "string" || v.id.length < 1 || v.id.length > 100) return undefined;
  if (v.type === "rescan.request") return { type: "rescan.request", id: v.id };
  if (v.type === "rescan.reply" && typeof v.result === "string" && RESCAN_REPLIES.includes(v.result)) return { type: "rescan.reply", id: v.id, result: v.result as RescanReply | "limited" };
  return undefined;
}
/**
 * "Rescan" for another seat: a request on the table's data channel, never a game action, so it never moves baseSeq. The other client
 * runs its own Scan field on its local camera and answers `started` or `off` (its Auto-detect is off). `from` is the SFU-bound seat,
 * so a spectator (no seat) never reaches this class. Both sides keep the 15 s limit per requester.
 */
export class RescanChannel {
  private pending = new Map<string, { owner: number; resolve: (result: RescanResult) => void; timer: ReturnType<typeof setTimeout> }>();
  private lastSent = new Map<number, number>();
  private lastAccepted = new Map<number, number>();
  private closed = false;
  constructor(private seat: number, private send: (message: RescanMessage, destination: number) => Promise<void>,
    private handle: (from: number) => RescanReply, private now = () => Date.now(), private wait = 4000) {}
  async request(owner: number): Promise<RescanResult> {
    if (this.closed || owner === this.seat) return "unavailable";
    if (this.now() - (this.lastSent.get(owner) ?? -Infinity) < RESCAN_EVERY_MS) return "limited";
    this.lastSent.set(owner, this.now());
    const id = crypto.randomUUID();
    const answer = new Promise<RescanResult>(resolve => {
      const timer = setTimeout(() => { this.pending.delete(id); resolve("unavailable"); }, this.wait);
      this.pending.set(id, { owner, resolve, timer });
    });
    try { await this.send({ type: "rescan.request", id }, owner); } catch { const p = this.pending.get(id); if (p) { clearTimeout(p.timer); this.pending.delete(id); } return "unavailable"; }
    return answer;
  }
  async receive(from: number, input: unknown) {
    const message = rescanMessage(input); if (this.closed || !message) return;
    if (message.type === "rescan.request") {
      if (from === this.seat) return;
      const limited = this.now() - (this.lastAccepted.get(from) ?? -Infinity) < RESCAN_EVERY_MS;
      if (!limited) this.lastAccepted.set(from, this.now());
      const result = limited ? "limited" : this.handle(from);
      await this.send({ type: "rescan.reply", id: message.id, result }, from).catch(() => undefined);
    } else {
      const pending = this.pending.get(message.id);
      if (!pending || pending.owner !== from) return;
      clearTimeout(pending.timer); this.pending.delete(message.id); pending.resolve(message.result);
    }
  }
  close() { this.closed = true; for (const p of this.pending.values()) { clearTimeout(p.timer); p.resolve("unavailable"); } this.pending.clear(); }
}
