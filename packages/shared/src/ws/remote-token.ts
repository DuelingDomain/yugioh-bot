import { z } from "zod";
import { signToken, verifyToken } from "../internal-auth/index.js";
export const REMOTE_CONNECTION_TTL_MS = 5 * 60_000;
const claimsSchema = z.strictObject({
  slug: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/), guildId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  userId: z.number().int().positive().safe(), /** Null is a spectator, as in duel tokens. */ seat: z.number().int().min(0).max(3).nullable(), expiresAt: z.number().int().nonnegative().safe(),
});
export type RemoteConnectionTokenClaims = z.infer<typeof claimsSchema>;
export function createRemoteConnectionToken(claims: RemoteConnectionTokenClaims, secret: string): string {
  return signToken("remote-room", claimsSchema.parse(claims), secret);
}
export function verifyRemoteConnectionToken(token: string, secret: string, now = Date.now()): RemoteConnectionTokenClaims | null {
  return verifyToken("remote-room", token, secret, value => {
    const parsed = claimsSchema.safeParse(value);
    return parsed.success && parsed.data.expiresAt > now ? parsed.data : null;
  });
}

/**
 * Lets the seated player's own browser connect to `/remote-video` for its seat (the "table link"): it sends the in-page webcam to viewers
 * without WebRTC and exchanges table data with them. Short-lived, and a separate purpose from the viewer token, so a viewer token never publishes.
 */
export const REMOTE_VIDEO_PUBLISH_TTL_MS = 60_000;
const publishSchema = claimsSchema.extend({ seat: z.number().int().min(0).max(3) });
export type RemoteVideoPublishClaims = z.infer<typeof publishSchema>;
export function createRemoteVideoPublishToken(claims: RemoteVideoPublishClaims, secret: string): string {
  return signToken("remote-video-publish", publishSchema.parse(claims), secret);
}
export function verifyRemoteVideoPublishToken(token: string, secret: string, now = Date.now()): RemoteVideoPublishClaims | null {
  return verifyToken("remote-video-publish", token, secret, value => {
    const parsed = publishSchema.safeParse(value);
    return parsed.success && parsed.data.expiresAt > now ? parsed.data : null;
  });
}
