import { z } from "zod";
import type { RemoteEvent, RemoteState, RemoteTable } from "./types.js";
import type { RoomPatch } from "./delta.js";
const requestId = z.string().min(1).max(100);
/** The Visibility choice a new Remote table starts with in the creator and at the API. Solo tables are always private. */
export const REMOTE_DEFAULT_VISIBILITY = "private" as const;
/** Shared by the ws relay and the future LiveKit data-channel adapter. Never send frames/audio here. */
export const remoteDataMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("recognition.request"), feedOwnerSeat: z.number().int().min(0).max(3),
    x: z.number().min(0).max(1), y: z.number().min(0).max(1), requestId, force: z.boolean().optional() }),
  z.strictObject({ type: z.literal("recognition.result"), requestId, candidates: z.array(z.strictObject({
    cardId: z.number().int().positive().max(0xffffffff), name: z.string().min(1).max(200), score: z.number().min(0).max(1),
  })).max(5), tier: z.enum(["sure", "not sure", "low match"]), faceDown: z.boolean(), covered: z.boolean() }),
]);
export type RemoteDataMessage = z.infer<typeof remoteDataMessageSchema>;
const normalizedPoint=z.strictObject({x:z.number().min(0).max(1),y:z.number().min(0).max(1)});
/** A mat corner may lie outside the picture: a fit to a printed mat can put an off-camera row up to half a picture away (the same limits as createFieldCalibration). Card outlines stay inside the picture. */
const calibrationCornerPoint=z.strictObject({x:z.number().min(-.5).max(1.5),y:z.number().min(-.5).max(1.5)});
/** Ephemeral LiveKit snapshot. Its authenticated sender is the feed owner. Backs carry geometry only. */
export const remoteFieldTracksSchema=z.strictObject({type:z.literal('field.tracks'),cards:z.array(z.strictObject({
  ref:z.string().min(1).max(100),cardId:z.number().int().positive().max(0xffffffff),name:z.string().min(1).max(200).optional(),
  quad:z.array(normalizedPoint).length(4).refine(q=>{
    const cross=q.map((a,i)=>{const b=q[(i+1)%4],c=q[(i+2)%4];return (b.x-a.x)*(c.y-b.y)-(b.y-a.y)*(c.x-b.x);});
    return cross.every(v=>v>1e-7)||cross.every(v=>v< -1e-7);
  }),
})).max(20),backs:z.array(z.strictObject({
  ref:z.string().min(1).max(100),zone:z.enum(['M1','M2','M3','M4','M5','S1','S2','S3','S4','S5','EMZ1','EMZ2','FIELD','DECK','EXTRA']),
  quad:z.array(normalizedPoint).length(4),
})).max(22).optional(),calibration:z.strictObject({
  version:z.literal(1),layout:z.literal(3).optional(),zoneSpacing:z.number().min(.85).max(1.4).optional(),zones:z.record(z.string().max(12),z.strictObject({x:z.number().min(-.5).max(1.5),y:z.number().min(-.5).max(1.5),w:z.number().min(.03).max(2),h:z.number().min(.03).max(2)})).refine(o=>Object.keys(o).length<=17).optional(),corners:z.array(calibrationCornerPoint).length(4),
  orientation:z.strictObject({playerSide:z.enum(['bottom','left','top','right']),mirrored:z.boolean()}),
}).optional(),mode:z.literal('tap').optional()});
export type RemoteFieldTracks=z.infer<typeof remoteFieldTracksSchema>;
export type RemoteFieldCard=RemoteFieldTracks['cards'][number];
export type RemoteDataPayload = { slug: string; fromSeat: number; message: RemoteDataMessage };
export type RemoteSnapshot = { table: RemoteTable; state: RemoteState; events: RemoteEvent[] };
export type RemoteAck = { ok: true } | { ok: false; error: string; retryAfterMs?: number };
/**
 * A small patch of one viewer's own projected view. The ops are relative to that viewer's `RemoteSnapshot` (`{ table, state, events }`).
 * Apply it only when `base` equals the `table.lastSeq` the client holds. A socket that did not join with `patch: 1` never gets one.
 * Some changes keep the same sequence number (idle clock, idle warning): those go as a full `remote:private`, never as a patch, because a browser drops a patch whose `seq` is not above its `base`.
 */
export type RemotePatchMessage = RoomPatch & { slug: string };
export interface RemoteServerEvents {
  "remote:patch": (payload: RemotePatchMessage) => void;
  "remote:private": (payload: RemoteSnapshot) => void;
  "remote:changed": (payload: RemoteSnapshot) => void;
  "remote:data": (payload: RemoteDataPayload) => void;
  "remote:subscription-expired": (payload: { slug: string }) => void;
}
export interface RemoteClientEvents {
  "remote:join": (payload: { token: string; patch?: 1 }, ack?: (result: RemoteAck) => void) => void;
  "remote:leave": () => void;
  "remote:data": (payload: RemoteDataMessage, ack?: (result: RemoteAck) => void) => void;
}
export const remoteSocketRoom = (guildId: string, slug: string) => `remote:${guildId}:${slug}`;
/** Spectators stay out of the player room: `remote:changed` and `remote:data` of that room never reach them. */
export const remoteSpectatorSocketRoom = (guildId: string, slug: string) => `remote-spectators:${guildId}:${slug}`;
