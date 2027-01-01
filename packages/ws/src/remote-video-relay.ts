import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import {
  verifyRemoteConnectionToken, verifyRemotePhoneToken, verifyRemoteVideoPublishToken, type RemoteConnectionTokenClaims, type RemotePhoneClaims,
  type RemoteVideoPublishClaims,
  REMOTE_VIDEO_PATH, REMOTE_VIDEO_HEADER_BYTES, REMOTE_VIDEO_MAX_FRAME_BYTES, REMOTE_VIDEO_ROOM_SEAT,
  REMOTE_VIDEO_PHONE_TOPIC, REMOTE_VIDEO_CONTROL_TOPIC, RemoteVideoType, RemoteVideoFlags,
  decodeRemoteVideoFrame, decodeRemoteVideoJson, encodeRemoteVideoJson, hasRemoteVideoFlag,
} from "@yugidraft/shared/ws";

/**
 * In-memory WebSocket relay for table video where WebRTC is not available (verified Discord Activities set
 * `RTCPeerConnection = null`). A phone/webcam companion publishes encoded frames for its seat; the seated players
 * and spectators of the table view them. Nothing is written to disk and nothing is recorded: per seat, only the
 * latest decoder config and keyframe stay in memory, so a viewer that joins late can draw a picture at once.
 *
 * A seated player of the website holds a "table link" (role `table`): it is the in-page webcam's way to the viewers without WebRTC, and the
 * path for table data between those players and the website players (who otherwise use LiveKit). One camera is active per seat: a companion
 * or phone camera (role `publisher`) always wins over the table link, which then stands by. The relay tells each source when a viewer
 * needs its video (`demand.video`), so it encodes nothing otherwise, and tells table links which seats are relay viewers (`demand.peers`).
 *
 * Handshake: the first message must be a JSON text message within `authTimeoutMs` (default 5 s), else close 4401.
 * Tokens never go in the URL.
 *   { role: "publisher", token: <remote-phone device token>, mode?: "video" | "scan" }
 *   { role: "table", token: <remote-video-publish token of a seated player> }
 *   { role: "viewer", token: <remote-room connection token>, need?: number[] }  (need: seats whose video it shows; default all)
 * After a reply `{ type: "auth", ok: true, ... }` every message is a binary frame (see remote-video-protocol.ts).
 *
 * Access is checked again on every heartbeat: a revoked pair or a lost seat/spectator slot closes the socket with 4403.
 * A camera goes sooner when the web app asks for a check (`recheck`), and before a viewer gets its cached picture.
 */

export const REMOTE_VIDEO_CLOSE = {
  AUTH_FAILED: 4401,
  REVOKED: 4403,
  REPLACED: 4409,
  ROOM_FULL: 4429,
} as const;

export type RemoteVideoRelayOptions = {
  secret: string;
  /** Same check as Socket.IO `remote:join`: the seat or spectator slot is still valid. */
  canRead: (claims: RemoteConnectionTokenClaims) => boolean;
  /** The device token still matches a used, unrevoked pair whose owner holds the seat. */
  checkPhoneActive: (claims: RemotePhoneClaims) => boolean;
  /** The player still holds the seat at a table that has not ended. */
  canPublish: (claims: RemoteVideoPublishClaims) => boolean;
  path?: string;
  authTimeoutMs?: number;
  heartbeatMs?: number;
  /**
   * Delta frames are skipped for a viewer whose send buffer is above this. Keyframes still go, until the buffer is above four
   * times this. Frames with the config flag (also a keyframe) always go.
   */
  backpressureBytes?: number;
  /** A viewer whose send buffer is above this is dropped at the next send. */
  maxBufferedBytes?: number;
  maxViewersPerRoom?: number;
  /** Least time between two keyframe requests to one publisher. */
  keyframeRequestIntervalMs?: number;
  maxVideoFramesPerSecond?: number;
  maxDataMessagesPerSecond?: number;
};

type RateWindow = { start: number; count: number };
type Room = { key: string; publishers: Map<number, Publisher>; tables: Map<number, TableLink>; viewers: Set<Viewer> };
type Stream = {
  ws: WebSocket; room: Room; seat: number; demand?: string;
  config?: Uint8Array; keyframe?: Uint8Array; lastKeyframeRequest: number; video: RateWindow; data: RateWindow;
};
type Publisher = Stream & { role: "publisher"; claims: RemotePhoneClaims; mode: "video" | "scan" };
/** A website player's table link. `off`: its camera is off. `demand` is the last message sent to it. */
type TableLink = Stream & { role: "table"; claims: RemoteVideoPublishClaims; mode: "video" | "off" };
type Source = Publisher | TableLink;
type Viewer = {
  role: "viewer"; ws: WebSocket; room: Room; claims: RemoteConnectionTokenClaims;
  /** Seats whose video this viewer shows. */
  need: Set<number>;
  /** Seats whose next frame must be a keyframe: nothing joined yet, or a delta was skipped. */
  waiting: Set<number>; data: RateWindow;
};
type Client = Source | Viewer;
type Connection = { alive: boolean; client: Client | null; authTimer?: NodeJS.Timeout };
type IncomingData = { topic: string; toSeat?: number; payload?: unknown };

const ALL_SEATS = [0, 1, 2, 3];
const TOPIC = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_AUTH_BYTES = 4096;
/** Above this multiple of `backpressureBytes`, keyframes are skipped too: large frames only deepen the backlog. */
const KEYFRAME_BACKPRESSURE_FACTOR = 4;
/** A slow viewer asks a camera for a keyframe less often than a new viewer: the extra keyframes cost every viewer. */
const BACKPRESSURE_KEYFRAME_INTERVAL_MS = 2000;

function pathOf(url: string | undefined) {
  try { return new URL(url ?? "/", "http://relay.invalid").pathname; } catch { return ""; }
}
function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  return Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
}
function safe(check: () => boolean) {
  try { return check() === true; } catch { return false; }
}
function take(window: RateWindow, limit: number) {
  const now = Date.now();
  if (now - window.start >= 1000) { window.start = now; window.count = 0; }
  return ++window.count <= limit;
}
const seatList = (value: unknown): Set<number> | null =>
  Array.isArray(value) && value.length <= ALL_SEATS.length && value.every(seat => ALL_SEATS.includes(seat as number)) ? new Set(value as number[]) : null;
function parseIncomingData(payload: Uint8Array): IncomingData | null {
  const value = decodeRemoteVideoJson<Record<string, unknown>>(payload);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof value.topic !== "string" || !TOPIC.test(value.topic)) return null;
  const validSeat = (seat: unknown): seat is number => Number.isInteger(seat) && ((seat as number) <= 3 && (seat as number) >= 0 || seat === REMOTE_VIDEO_ROOM_SEAT);
  const raw = value.toSeat ?? undefined;
  let toSeat: number | undefined;
  if (raw !== undefined) { if (!validSeat(raw)) return null; toSeat = raw; }
  return { topic: value.topic, toSeat, payload: value.payload };
}

export function attachRemoteVideoRelay(httpServer: HttpServer, options: RemoteVideoRelayOptions) {
  const path = options.path ?? REMOTE_VIDEO_PATH;
  const authTimeoutMs = options.authTimeoutMs ?? 5000;
  const heartbeatMs = options.heartbeatMs ?? 25_000;
  const backpressureBytes = options.backpressureBytes ?? 128_000;
  const maxBufferedBytes = options.maxBufferedBytes ?? 8 * 1024 * 1024;
  const maxViewersPerRoom = options.maxViewersPerRoom ?? 64;
  const keyframeRequestIntervalMs = options.keyframeRequestIntervalMs ?? 1000;
  const maxVideoFps = options.maxVideoFramesPerSecond ?? 120;
  const maxDataPerSecond = options.maxDataMessagesPerSecond ?? 100;

  // Video is already compressed: no per-message deflate.
  const wss = new WebSocketServer({ noServer: true, maxPayload: REMOTE_VIDEO_MAX_FRAME_BYTES + REMOTE_VIDEO_HEADER_BYTES, perMessageDeflate: false });
  const rooms = new Map<string, Room>();
  const connections = new Map<WebSocket, Connection>();

  const roomKey = (guildId: string, slug: string) => `${guildId}:${slug}`;
  function roomFor(guildId: string, slug: string) {
    const key = roomKey(guildId, slug);
    let room = rooms.get(key);
    if (!room) rooms.set(key, room = { key, publishers: new Map(), tables: new Map(), viewers: new Set() });
    return room;
  }
  function dropRoomIfEmpty(room: Room) {
    if (!room.publishers.size && !room.tables.size && !room.viewers.size && rooms.get(room.key) === room) rooms.delete(room.key);
  }
  /** Sends one binary frame. False when the socket is not open or was dropped for a full buffer. */
  function send(ws: WebSocket, frame: Uint8Array) {
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > maxBufferedBytes) { ws.terminate(); return false; }
    ws.send(frame, { binary: true });
    return true;
  }
  function sendText(ws: WebSocket, value: unknown) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
  }
  const isOwner = (pub: Source, viewer: Viewer) => viewer.claims.seat === pub.seat && viewer.claims.userId === pub.claims.userId;
  /** The one camera of a seat: a companion or phone camera wins over the website player's table link. */
  const sourceOf = (room: Room, seat: number): Source | undefined => room.publishers.get(seat) ?? room.tables.get(seat);

  function rosterFrame(room: Room) {
    const publishers = ALL_SEATS.flatMap(seat => {
      const source = sourceOf(room, seat);
      if (!source) return [];
      return [source.role === "publisher" ? { seat, userId: source.claims.userId, pairId: source.claims.id, mode: source.mode }
        : { seat, userId: source.claims.userId, mode: source.mode, kind: "table" }];
    });
    return encodeRemoteVideoJson(RemoteVideoType.ROSTER, REMOTE_VIDEO_ROOM_SEAT, { publishers });
  }
  function broadcastRoster(room: Room) {
    const frame = rosterFrame(room);
    for (const viewer of room.viewers) send(viewer.ws, frame);
  }
  function dataFrame(seat: number, envelope: Record<string, unknown>) {
    try { return encodeRemoteVideoJson(RemoteVideoType.DATA, seat, envelope); } catch { return null; }
  }
  /** Tells a publisher that its owner's DuelCam view is open ("Live in DuelCam"). */
  function sendReady(pub: Publisher, viewer: Viewer) {
    const frame = dataFrame(pub.seat, { topic: REMOTE_VIDEO_PHONE_TOPIC, fromSeat: viewer.claims.seat, fromUserId: viewer.claims.userId, fromRole: "server", payload: { type: "ready" } });
    if (frame) send(pub.ws, frame);
  }
  /** Send demand only on change. Only table links need the list of relay peers. */
  function updateDemand(room: Room) {
    const viewers = [...room.viewers];
    for (const source of [...room.tables.values(), ...room.publishers.values()]) {
      const video = sourceOf(room, source.seat) === source && viewers.some(viewer => viewer.need.has(source.seat));
      const peers = source.role === "publisher" ? [] : [...new Set(viewers.flatMap(viewer =>
        viewer.claims.seat !== null && viewer.claims.userId !== source.claims.userId ? [viewer.claims.seat] : []))].sort((a, b) => a - b);
      const next = JSON.stringify({ video, peers });
      if (next === source.demand) continue;
      source.demand = next;
      // The cached picture belongs to a stream that stopped: a later viewer must not get it.
      if (!video) { source.config = undefined; source.keyframe = undefined; }
      const frame = dataFrame(REMOTE_VIDEO_ROOM_SEAT, { topic: REMOTE_VIDEO_CONTROL_TOPIC, fromSeat: null, fromRole: "server", payload: { type: "demand", video, peers } });
      if (frame) send(source.ws, frame);
    }
  }
  /** Closes a socket that lost its access. Its frames stop and its cached picture is gone before the close finishes. */
  function revoke(ws: WebSocket) {
    const conn = connections.get(ws);
    const client = conn?.client;
    if (!conn || !client) return;
    conn.client = null;
    detach(client);
    ws.close(REMOTE_VIDEO_CLOSE.REVOKED, "Access revoked");
  }
  /** A revoked companion or phone camera goes at once, not at the next heartbeat: the table link takes its seat back. */
  function dropRevokedPublisher(room: Room, seat: number) {
    const pub = room.publishers.get(seat);
    if (pub && !safe(() => options.checkPhoneActive(pub.claims))) revoke(pub.ws);
  }
  function dropRevokedPublishers(room: Room) {
    for (const seat of [...room.publishers.keys()]) dropRevokedPublisher(room, seat);
  }
  /** A source that just became the camera of its seat: its cached picture for the viewers, and a fresh keyframe. */
  function startStream(source: Source, viewer: Viewer) {
    if (source.mode !== "video" || !viewer.need.has(source.seat)) return;
    // A still picture at once. Deltas resume from the next live keyframe, which is asked for now.
    if (source.config) send(viewer.ws, source.config);
    if (source.keyframe && source.keyframe !== source.config) send(viewer.ws, source.keyframe);
    requestKeyframe(source);
  }
  function requestKeyframe(pub: Source, minIntervalMs = keyframeRequestIntervalMs) {
    const now = Date.now();
    if (pub.mode !== "video" || now - pub.lastKeyframeRequest < minIntervalMs) return;
    pub.lastKeyframeRequest = now;
    const frame = dataFrame(REMOTE_VIDEO_ROOM_SEAT, { topic: REMOTE_VIDEO_CONTROL_TOPIC, fromSeat: null, fromRole: "server", payload: { type: "keyframe-request" } });
    if (frame) send(pub.ws, frame);
  }

  function addPublisher(pub: Publisher) {
    const { room } = pub;
    const previous = room.publishers.get(pub.seat);
    room.publishers.set(pub.seat, pub);
    if (previous && previous !== pub) previous.ws.close(REMOTE_VIDEO_CLOSE.REPLACED, "Replaced by a newer camera");
    // A new stream starts: every viewer needs its first keyframe.
    for (const viewer of room.viewers) viewer.waiting.add(pub.seat);
    broadcastRoster(room);
    updateDemand(room);
    for (const viewer of room.viewers) if (isOwner(pub, viewer)) { sendReady(pub, viewer); break; }
  }
  function addTable(table: TableLink) {
    const { room } = table;
    const previous = room.tables.get(table.seat);
    room.tables.set(table.seat, table);
    if (previous && previous !== table) previous.ws.close(REMOTE_VIDEO_CLOSE.REPLACED, "Replaced by a newer window");
    for (const viewer of room.viewers) viewer.waiting.add(table.seat);
    broadcastRoster(room);
    updateDemand(room);
  }
  /** The website webcam of a table link turned on or off. */
  function setCamera(table: TableLink, on: boolean) {
    if (on) dropRevokedPublisher(table.room, table.seat);
    const mode = on ? "video" : "off";
    if (mode === table.mode) return;
    table.mode = mode;
    table.config = undefined; table.keyframe = undefined;
    for (const viewer of table.room.viewers) viewer.waiting.add(table.seat);
    broadcastRoster(table.room);
    updateDemand(table.room);
  }
  function addViewer(viewer: Viewer) {
    const { room } = viewer;
    room.viewers.add(viewer);
    send(viewer.ws, rosterFrame(room));
    for (const seat of ALL_SEATS) {
      const source = sourceOf(room, seat);
      if (!source) continue;
      startStream(source, viewer);
      if (source.role === "publisher" && isOwner(source, viewer)) sendReady(source, viewer);
    }
    updateDemand(room);
  }
  function setNeed(viewer: Viewer, need: Set<number>) {
    dropRevokedPublishers(viewer.room); // No cached picture of a camera that may not publish.
    const added = [...need].filter(seat => !viewer.need.has(seat));
    viewer.need = need;
    for (const seat of added) {
      viewer.waiting.add(seat);
      const source = sourceOf(viewer.room, seat);
      if (source) startStream(source, viewer);
    }
    updateDemand(viewer.room);
  }
  function detach(client: Client) {
    const { room } = client;
    if (client.role === "publisher") {
      if (room.publishers.get(client.seat) === client) {
        room.publishers.delete(client.seat);
        // The table link's stream takes the seat: it starts with a keyframe.
        for (const viewer of room.viewers) viewer.waiting.add(client.seat);
        broadcastRoster(room); updateDemand(room);
      }
    } else if (client.role === "table") {
      if (room.tables.get(client.seat) === client) { room.tables.delete(client.seat); broadcastRoster(room); }
    } else {
      room.viewers.delete(client);
      updateDemand(room);
    }
    dropRoomIfEmpty(room);
  }

  function relayVideo(pub: Source, buf: Buffer, flags: number) {
    // Only the camera of the seat sends: not a replaced or revoked one, and a table link only while its camera is on.
    if (sourceOf(pub.room, pub.seat) !== pub || (pub.role === "table" && pub.mode !== "video")) return;
    if (!take(pub.video, maxVideoFps)) {
      // Over the frame cap: the chain is broken for everyone until the next keyframe.
      for (const viewer of pub.room.viewers) viewer.waiting.add(pub.seat);
      requestKeyframe(pub);
      return;
    }
    buf[1] = pub.seat; // Never trust the client's seat byte.
    const key = hasRemoteVideoFlag(flags, RemoteVideoFlags.KEYFRAME), config = hasRemoteVideoFlag(flags, RemoteVideoFlags.CONFIG);
    if (pub.mode === "video") {
      if (config) { pub.config = buf; if (!key) pub.keyframe = undefined; }
      // A keyframe of another codec (for example H.264 → VP8) makes the cached description stale.
      if (key && !config && pub.config && pub.config[3] !== buf[3]) pub.config = undefined;
      if (key) pub.keyframe = buf;
    }
    for (const viewer of pub.room.viewers) {
      // Scan mode is the owner's private card reader: no other player and no spectator sees it.
      if (pub.mode === "scan" && !isOwner(pub, viewer)) continue;
      if (!viewer.need.has(pub.seat)) continue;
      if (key) {
        // Badly backed up: it resumes on a later keyframe, once its buffer drained. A keyframe with the config flag always
        // goes: it resets the viewer's decoder once, and later keyframes do not carry that reset.
        if (!config && viewer.ws.bufferedAmount > backpressureBytes * KEYFRAME_BACKPRESSURE_FACTOR) viewer.waiting.add(pub.seat);
        else if (send(viewer.ws, buf)) viewer.waiting.delete(pub.seat);
        continue;
      }
      if (config) { send(viewer.ws, buf); viewer.waiting.add(pub.seat); continue; }
      if (viewer.waiting.has(pub.seat)) continue;
      if (viewer.ws.bufferedAmount > backpressureBytes) {
        // A skipped delta breaks the chain: skip the rest until the next keyframe.
        viewer.waiting.add(pub.seat);
        requestKeyframe(pub, Math.max(keyframeRequestIntervalMs, BACKPRESSURE_KEYFRAME_INTERVAL_MS));
        continue;
      }
      send(viewer.ws, buf);
    }
  }

  function relayPublisherData(pub: Publisher, message: IncomingData) {
    if (pub.room.publishers.get(pub.seat) !== pub) return;
    if (!take(pub.data, maxDataPerSecond)) return;
    // A camera token speaks on the camera topic only: it cannot put table data in front of the players.
    if (message.topic !== REMOTE_VIDEO_PHONE_TOPIC) return;
    const payload = message.payload as { type?: unknown; mode?: unknown } | undefined;
    if (payload?.type === "status" && (payload.mode === "video" || payload.mode === "scan") && payload.mode !== pub.mode) {
      pub.mode = payload.mode;
      pub.config = undefined; pub.keyframe = undefined;
      for (const viewer of pub.room.viewers) viewer.waiting.add(pub.seat);
      broadcastRoster(pub.room);
      // Back to video: the viewers wait for a keyframe, so ask for one at once.
      if (pub.mode === "video") requestKeyframe(pub);
    }
    // A camera talks to its owner (default), or to every seated player with toSeat 255. Never to spectators.
    const toSeat = message.toSeat ?? pub.seat;
    if (toSeat !== pub.seat && toSeat !== REMOTE_VIDEO_ROOM_SEAT) return;
    const frame = dataFrame(pub.seat, { topic: message.topic, fromSeat: pub.seat, fromUserId: pub.claims.userId, fromPairId: pub.claims.id, fromRole: "publisher", toSeat, payload: message.payload });
    if (!frame) return;
    for (const viewer of pub.room.viewers) {
      if (viewer.claims.seat === null) continue;
      if (toSeat === pub.seat ? isOwner(pub, viewer) : true) send(viewer.ws, frame);
    }
  }
  /** Table data from a website player: to the relay viewers who are seated players, as a viewer's own message. Never to spectators. */
  function relayTableData(table: TableLink, message: IncomingData) {
    if (!take(table.data, maxDataPerSecond)) return;
    if (message.topic === REMOTE_VIDEO_CONTROL_TOPIC) {
      const payload = message.payload as { type?: unknown; on?: unknown } | undefined;
      if (payload?.type === "camera" && typeof payload.on === "boolean") setCamera(table, payload.on);
      return;
    }
    const toSeat = message.toSeat;
    if (toSeat === undefined || toSeat === table.seat) return;
    const frame = dataFrame(table.seat, { topic: message.topic, fromSeat: table.seat, fromUserId: table.claims.userId, fromRole: "viewer", toSeat, payload: message.payload });
    if (!frame) return;
    for (const viewer of table.room.viewers) {
      if (viewer.claims.seat === null || viewer.claims.userId === table.claims.userId) continue;
      if (toSeat === REMOTE_VIDEO_ROOM_SEAT || viewer.claims.seat === toSeat) send(viewer.ws, frame);
    }
  }
  function relayViewerData(viewer: Viewer, message: IncomingData) {
    const seat = viewer.claims.seat;
    if (seat === null) return; // Spectators cannot send table data.
    if (!take(viewer.data, maxDataPerSecond)) return;
    const toSeat = message.toSeat ?? seat;
    const frame = dataFrame(seat, { topic: message.topic, fromSeat: seat, fromUserId: viewer.claims.userId, fromRole: "viewer", toSeat, payload: message.payload });
    if (!frame) return;
    const room = viewer.room;
    if (toSeat === seat) {
      // Own seat: the player's own camera (ready, capture, scan, cancel).
      const pub = room.publishers.get(seat);
      if (pub && pub.claims.userId === viewer.claims.userId) send(pub.ws, frame);
      return;
    }
    // Another seat, or 255 for every seated player. Spectators never receive player data.
    for (const other of room.viewers) {
      if (other === viewer || other.claims.seat === null) continue;
      if (toSeat === REMOTE_VIDEO_ROOM_SEAT || other.claims.seat === toSeat) send(other.ws, frame);
    }
    for (const table of room.tables.values()) {
      if (table.claims.userId === viewer.claims.userId || table.seat === seat) continue;
      if (toSeat === REMOTE_VIDEO_ROOM_SEAT || table.seat === toSeat) send(table.ws, frame);
    }
  }

  function onFrame(client: Client, buf: Buffer) {
    const frame = decodeRemoteVideoFrame(buf);
    if (!frame) return;
    if (frame.type === RemoteVideoType.VIDEO) {
      if (client.role !== "viewer" && frame.payload.byteLength <= REMOTE_VIDEO_MAX_FRAME_BYTES) relayVideo(client, buf, frame.flags);
      return;
    }
    if (frame.type !== RemoteVideoType.DATA) return; // ROSTER is server-only.
    const message = parseIncomingData(frame.payload);
    if (!message) return;
    if (client.role === "publisher") relayPublisherData(client, message);
    else if (client.role === "table") relayTableData(client, message);
    else if (message.topic === REMOTE_VIDEO_CONTROL_TOPIC) {
      // Spectators may say which seats they show; it goes to the server only.
      const payload = message.payload as { type?: unknown; seats?: unknown } | undefined;
      const need = payload?.type === "need" ? seatList(payload.seats) : null;
      if (need && take(client.data, maxDataPerSecond)) setNeed(client, need);
    } else relayViewerData(client, message);
  }

  function authenticate(ws: WebSocket, conn: Connection, data: Buffer) {
    const fail = (error: string) => {
      sendText(ws, { type: "auth", ok: false, error });
      ws.close(REMOTE_VIDEO_CLOSE.AUTH_FAILED, "Authentication failed");
    };
    let message: { role?: unknown; token?: unknown; mode?: unknown; need?: unknown } | null = null;
    try { if (data.byteLength <= MAX_AUTH_BYTES) message = JSON.parse(data.toString("utf8")); } catch { /* Answered below. */ }
    if (!message || typeof message !== "object" || typeof message.token !== "string") return fail("Invalid auth message");
    const token = message.token;
    if (message.role === "publisher") {
      const claims = verifyRemotePhoneToken("device", token, options.secret);
      if (!claims || !safe(() => options.checkPhoneActive(claims))) return fail("Invalid or revoked camera token");
      const mode = message.mode === "scan" ? "scan" : "video";
      const pub: Publisher = { role: "publisher", ws, room: roomFor(claims.guildId, claims.slug), claims, seat: claims.seat, mode,
        lastKeyframeRequest: 0, video: { start: 0, count: 0 }, data: { start: 0, count: 0 } };
      conn.client = pub;
      sendText(ws, { type: "auth", ok: true, role: "publisher", seat: claims.seat, slug: claims.slug, userId: claims.userId, pairId: claims.id, mode });
      addPublisher(pub);
      return;
    }
    if (message.role === "table") {
      const claims = verifyRemoteVideoPublishToken(token, options.secret);
      if (!claims || !safe(() => options.canPublish(claims))) return fail("Invalid or revoked camera token");
      const table: TableLink = { role: "table", ws, room: roomFor(claims.guildId, claims.slug), claims, seat: claims.seat, mode: "off",
        lastKeyframeRequest: 0, video: { start: 0, count: 0 }, data: { start: 0, count: 0 } };
      conn.client = table;
      sendText(ws, { type: "auth", ok: true, role: "table", seat: claims.seat, slug: claims.slug, userId: claims.userId });
      addTable(table);
      return;
    }
    if (message.role === "viewer") {
      const claims = verifyRemoteConnectionToken(token, options.secret);
      if (!claims || !safe(() => options.canRead(claims))) return fail("Invalid or revoked remote token");
      // Before the new viewer gets any cached picture.
      const open = rooms.get(roomKey(claims.guildId, claims.slug));
      if (open) dropRevokedPublishers(open);
      const room = roomFor(claims.guildId, claims.slug);
      if (room.viewers.size >= maxViewersPerRoom) {
        dropRoomIfEmpty(room);
        sendText(ws, { type: "auth", ok: false, error: "Room is full" });
        ws.close(REMOTE_VIDEO_CLOSE.ROOM_FULL, "Room is full");
        return;
      }
      const viewer: Viewer = { role: "viewer", ws, room, claims, need: seatList(message.need) ?? new Set(ALL_SEATS), waiting: new Set(ALL_SEATS), data: { start: 0, count: 0 } };
      conn.client = viewer;
      sendText(ws, { type: "auth", ok: true, role: "viewer", seat: claims.seat, slug: claims.slug, userId: claims.userId });
      addViewer(viewer);
      return;
    }
    fail("Unknown role");
  }

  wss.on("connection", (ws: WebSocket) => {
    const conn: Connection = { alive: true, client: null };
    connections.set(ws, conn);
    conn.authTimer = setTimeout(() => { if (!conn.client) ws.close(REMOTE_VIDEO_CLOSE.AUTH_FAILED, "Authentication timeout"); }, authTimeoutMs);
    ws.on("pong", () => { conn.alive = true; });
    ws.on("error", () => { /* ws closes the socket itself (for example 1009 for an oversized message). */ });
    ws.on("message", (data: RawData, isBinary: boolean) => {
      const buf = toBuffer(data);
      if (!conn.client) {
        if (ws.readyState !== WebSocket.OPEN) return;
        clearTimeout(conn.authTimer);
        if (isBinary) { sendText(ws, { type: "auth", ok: false, error: "Authenticate first" }); ws.close(REMOTE_VIDEO_CLOSE.AUTH_FAILED, "Authenticate first"); return; }
        authenticate(ws, conn, buf);
        return;
      }
      if (isBinary) onFrame(conn.client, buf);
    });
    ws.on("close", () => {
      clearTimeout(conn.authTimer);
      connections.delete(ws);
      if (conn.client) detach(conn.client);
      conn.client = null;
    });
  });

  function stillAllowed(client: Client) {
    if (client.role === "publisher") return safe(() => options.checkPhoneActive(client.claims));
    if (client.role === "table") return safe(() => options.canPublish(client.claims));
    return safe(() => options.canRead(client.claims));
  }
  const heartbeat = setInterval(() => {
    for (const [ws, conn] of connections) {
      if (!conn.alive) { ws.terminate(); continue; }
      conn.alive = false;
      try { ws.ping(); } catch { /* The close event cleans up. */ }
      if (conn.client && !stillAllowed(conn.client)) revoke(ws);
    }
  }, heartbeatMs);
  heartbeat.unref();

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Every other path (Socket.IO's /socket.io/) stays with its own upgrade handler.
    if (pathOf(req.url) !== path) return;
    wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, req));
  };
  httpServer.on("upgrade", onUpgrade);

  return {
    wss,
    /** Something changed at this table (revoke, Quit, camera choice): cameras that may not publish go now. */
    recheck(guildId: string, slug: string) {
      const room = rooms.get(roomKey(guildId, slug));
      if (room) dropRevokedPublishers(room);
    },
    /** Counts for health/debug: rooms, publishers and viewers now connected. */
    stats() {
      let publishers = 0, viewers = 0;
      for (const room of rooms.values()) { publishers += room.publishers.size + room.tables.size; viewers += room.viewers.size; }
      return { rooms: rooms.size, publishers, viewers };
    },
    close() {
      clearInterval(heartbeat);
      httpServer.off("upgrade", onUpgrade);
      for (const ws of connections.keys()) ws.terminate();
      return new Promise<void>(resolve => wss.close(() => resolve()));
    },
  };
}
