/**
 * Binary frame format of the `/remote-video` WebSocket relay. Verified Discord Activities set
 * `RTCPeerConnection = null`, so table video goes over a plain WebSocket instead of WebRTC.
 *
 * Every message after the JSON auth handshake is one binary frame:
 *
 * | byte  | field        |                                                        |
 * |-------|--------------|--------------------------------------------------------|
 * | 0     | type         | 1 = VIDEO, 2 = DATA, 3 = ROSTER                        |
 * | 1     | seat         | 0..3, or 255 for the room / server / a spectator       |
 * | 2     | flags        | bit 0 = KEYFRAME, bit 1 = CONFIG (decoder description) |
 * | 3     | codec        | 1 = H264, 2 = VP8, 3 = JPEG; 0 for DATA and ROSTER      |
 * | 4..7  | timestampMs  | uint32 big-endian, wraps at 2^32                       |
 * | 8..9  | width        | uint16 big-endian                                      |
 * | 10..11| height       | uint16 big-endian                                      |
 * | 12..  | payload      | codec bytes (VIDEO) or UTF-8 JSON (DATA, ROSTER)       |
 *
 * The server always overwrites the seat byte with the authenticated seat. JPEG frames are
 * independently decodable, so a JPEG publisher sets KEYFRAME on every frame.
 */

export const REMOTE_VIDEO_PATH = "/remote-video";
export const REMOTE_VIDEO_HEADER_BYTES = 12;
/** Largest VIDEO payload (header not included). */
export const REMOTE_VIDEO_MAX_FRAME_BYTES = 262_144;
/** Largest DATA or ROSTER payload (header not included). */
export const REMOTE_VIDEO_MAX_DATA_BYTES = 65_536;
/** Seat byte for frames that come from the room or the server, not from one seat. */
export const REMOTE_VIDEO_ROOM_SEAT = 255;
/** Same topic as the LiveKit phone channel, so the phone messages keep their meaning. */
export const REMOTE_VIDEO_PHONE_TOPIC = "remote.phone.v1";
/** Relay control messages (for example `{ type: "keyframe-request" }` from the server to a publisher). */
export const REMOTE_VIDEO_CONTROL_TOPIC = "remote.video.v1";

export const RemoteVideoType = { VIDEO: 1, DATA: 2, ROSTER: 3 } as const;
export type RemoteVideoType = (typeof RemoteVideoType)[keyof typeof RemoteVideoType];
export const RemoteVideoCodec = { NONE: 0, H264: 1, VP8: 2, JPEG: 3 } as const;
export type RemoteVideoCodec = (typeof RemoteVideoCodec)[keyof typeof RemoteVideoCodec];
export const RemoteVideoFlags = { KEYFRAME: 1, CONFIG: 2 } as const;
const KNOWN_FLAGS = RemoteVideoFlags.KEYFRAME | RemoteVideoFlags.CONFIG;

export type RemoteVideoHeader = {
  type: RemoteVideoType;
  seat: number;
  flags?: number;
  codec?: RemoteVideoCodec;
  timestampMs?: number;
  width?: number;
  height?: number;
};
export type RemoteVideoFrame = Required<RemoteVideoHeader> & { payload: Uint8Array };

const isType = (value: number): value is RemoteVideoType => value === 1 || value === 2 || value === 3;
const isCodec = (value: number): value is RemoteVideoCodec => value >= 0 && value <= 3;
const validSeat = (seat: number) => (Number.isInteger(seat) && seat >= 0 && seat <= 3) || seat === REMOTE_VIDEO_ROOM_SEAT;
const maxPayload = (type: RemoteVideoType) => type === RemoteVideoType.VIDEO ? REMOTE_VIDEO_MAX_FRAME_BYTES : REMOTE_VIDEO_MAX_DATA_BYTES;
const uint16 = (value: number | undefined, name: string) => {
  const v = value ?? 0;
  if (!Number.isInteger(v) || v < 0 || v > 0xffff) throw new RangeError(`Invalid ${name}`);
  return v;
};

/** Builds one frame. Throws a RangeError for a bad header field or a payload over the limit of its type. */
export function encodeRemoteVideoFrame(header: RemoteVideoHeader, payload: Uint8Array): Uint8Array {
  if (!isType(header.type)) throw new RangeError("Invalid frame type");
  if (!validSeat(header.seat)) throw new RangeError("Invalid seat");
  const codec = header.codec ?? RemoteVideoCodec.NONE;
  if (!isCodec(codec)) throw new RangeError("Invalid codec");
  if (header.type === RemoteVideoType.VIDEO && codec === RemoteVideoCodec.NONE) throw new RangeError("Video frames need a codec");
  if (payload.byteLength > maxPayload(header.type)) throw new RangeError("Payload too large");
  const timestamp = header.timestampMs ?? 0;
  if (!Number.isFinite(timestamp) || timestamp < 0) throw new RangeError("Invalid timestamp");
  const width = uint16(header.width, "width"), height = uint16(header.height, "height");
  const out = new Uint8Array(REMOTE_VIDEO_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer);
  out[0] = header.type;
  out[1] = header.seat;
  out[2] = (header.flags ?? 0) & KNOWN_FLAGS;
  out[3] = codec;
  view.setUint32(4, Math.floor(timestamp) % 2 ** 32);
  view.setUint16(8, width);
  view.setUint16(10, height);
  out.set(payload, REMOTE_VIDEO_HEADER_BYTES);
  return out;
}

/** Reads one frame without copying the payload. Null for a short, unknown or oversized frame. Unknown flag bits are ignored. */
export function decodeRemoteVideoFrame(buf: Uint8Array): RemoteVideoFrame | null {
  if (!(buf instanceof Uint8Array) || buf.byteLength < REMOTE_VIDEO_HEADER_BYTES) return null;
  const type = buf[0], seat = buf[1], codec = buf[3];
  if (!isType(type) || !validSeat(seat) || !isCodec(codec)) return null;
  if (type === RemoteVideoType.VIDEO && codec === RemoteVideoCodec.NONE) return null;
  if (buf.byteLength - REMOTE_VIDEO_HEADER_BYTES > maxPayload(type)) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    type, seat, flags: buf[2] & KNOWN_FLAGS, codec,
    timestampMs: view.getUint32(4), width: view.getUint16(8), height: view.getUint16(10),
    payload: buf.subarray(REMOTE_VIDEO_HEADER_BYTES),
  };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** A DATA or ROSTER frame with a JSON payload. Throws when the JSON is over REMOTE_VIDEO_MAX_DATA_BYTES. */
export function encodeRemoteVideoJson(type: RemoteVideoType, seat: number, obj: unknown): Uint8Array {
  return encodeRemoteVideoFrame({ type, seat }, encoder.encode(JSON.stringify(obj)));
}

/** Parses a JSON payload. Null for bad UTF-8, bad JSON or a payload over REMOTE_VIDEO_MAX_DATA_BYTES. */
export function decodeRemoteVideoJson<T = unknown>(payload: Uint8Array): T | null {
  if (!(payload instanceof Uint8Array) || payload.byteLength === 0 || payload.byteLength > REMOTE_VIDEO_MAX_DATA_BYTES) return null;
  try { return JSON.parse(decoder.decode(payload)) as T; } catch { return null; }
}

export const hasRemoteVideoFlag = (flags: number, flag: number) => (flags & flag) === flag;
