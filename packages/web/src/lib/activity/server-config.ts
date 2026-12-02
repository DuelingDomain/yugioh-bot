import { headers } from "next/headers";

/** LiveKit host for the `/livekit` URL Mapping. Only the host leaves the server, never a key. */
export function activityLivekitHost(): string | null {
  try { return process.env.LIVEKIT_URL ? new URL(process.env.LIVEKIT_URL).host : null; } catch { return null; }
}

/** The public website origin (WEB_URL) for links that leave Discord: phone QR codes, invites, the camera page, website pages. */
export async function activityPublicOrigin(): Promise<string> {
  try { if (process.env.WEB_URL) return new URL(process.env.WEB_URL).origin; } catch { /* fall back to the request host */ }
  const host = (await headers()).get("host");
  return host ? `https://${host}` : "";
}
