import { createHmac } from "node:crypto";

export type Purpose = "ws-broadcast" | "duel-host" | "bot-announce";
export type TokenPurpose = "remote-phone-pair" | "remote-phone-device" | "remote-phone-follow" | "admin-spectate" | "remote-room" | "remote-video-publish" | "duel-room" | "draft-room" | "tournament-room" | "discord-activity-session";

export function deriveKey(secret: string, purpose: Purpose | TokenPurpose): Buffer {
  return createHmac("sha256", secret).update(`yugidraft:${purpose}:v2`).digest();
}
