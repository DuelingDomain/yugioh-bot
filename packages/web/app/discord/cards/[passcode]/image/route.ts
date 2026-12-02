import { NextResponse } from "next/server";
import { isDiscordActivityEnabled } from "@/lib/discord-activity-token";
import { cardImageResponse } from "@/lib/card-image-response";

export const runtime = "nodejs";

/**
 * Card images for the DuelCam Activity. An `<img>` in Discord's iframe cannot send the Activity Bearer and has no Clerk
 * cookie, so this path needs no session (proxy.ts lets GET /discord/* through only while DISCORD_ACTIVITY_ENABLED=1).
 * Same disk cache as /api/cards/:passcode/image. Only a known card (artwork, catalog or engine card) may cause an upstream
 * fetch, in the Activity's own fetch bucket; misses are remembered. Alias art comes from the engine card file. 404 when off.
 */
export async function GET(request: Request, { params }: { params: Promise<{ passcode: string }> }) {
  if (!isDiscordActivityEnabled()) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { passcode } = await params;
  return cardImageResponse(request, passcode, async () => undefined, true);
}
