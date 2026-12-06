import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { isDiscordActivityCardArtEnabled, isDiscordActivityEnabled } from "@/lib/discord-activity-token";
import { cardImageResponse } from "@/lib/card-image-response";

export const runtime = "nodejs";

type CardFacts = { name: string; type: string | null; attribute: string | null; level: number | null; atk: number | null; def: number | null };

const escapeXml = (value: string) => value
  // Drop characters XML 1.0 cannot carry, then escape the five markup characters.
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** Words wrapped to at most `maxLines` lines of `maxChars` characters; the last line ends in an ellipsis when cut. */
function wrapName(name: string, maxChars: number, maxLines: number): string[] {
  const words = name.split(/\s+/).filter(Boolean).flatMap(word => {
    const chars = Array.from(word);
    const parts: string[] = [];
    for (let i = 0; i < chars.length; i += maxChars) parts.push(chars.slice(i, i + maxChars).join(""));
    return parts;
  });
  const lines: string[] = [];
  let cut = false;
  for (const word of words) {
    const last = lines.length - 1;
    if (last >= 0 && Array.from(`${lines[last]} ${word}`).length <= maxChars) lines[last] += ` ${word}`;
    else if (lines.length < maxLines) lines.push(word);
    else { cut = true; break; }
  }
  if (cut) lines[lines.length - 1] = `${Array.from(lines[lines.length - 1]).slice(0, maxChars - 1).join("").trimEnd()}…`;
  return lines.length ? lines : [""];
}

/** Card facts from the local catalog only. An alternate artwork ID resolves to its card. Never throws. */
function lookupCard(passcode: number): CardFacts | null {
  try {
    const db = getDb();
    const select = "select name, type, attribute, level, atk, def from card_catalog where ygoprodeck_id = ?";
    const mapped = db.prepare("select card_id from card_artworks where artwork_id = ?").get(passcode) as { card_id: number } | undefined;
    const row = (mapped ? db.prepare(select).get(mapped.card_id) : undefined) ?? db.prepare(select).get(passcode);
    return (row as CardFacts | undefined) ?? null;
  } catch {
    return null;
  }
}

/** Original Dueling Domain placeholder (no official artwork): dark navy and gold, name, type and stats as text. */
function placeholderSvg(passcode: number): string {
  const card = lookupCard(passcode);
  const name = card?.name?.trim() || `Card #${passcode}`;
  const nameLines = wrapName(name, 17, 3);
  const type = card?.type ?? "";
  const monster = card != null && (card.atk != null || (/monster|token/i.test(type) && !/spell|trap/i.test(type)));
  const typeLines = wrapName(card?.type ? [card.type, card.attribute].filter(Boolean).join(" · ") : "Card", 26, 2);
  const stat = (n: number | null) => n == null || n < 0 ? "?" : String(n);
  const levelOk = card?.level != null && card.level > 0;
  const stats = monster
    ? (/link/i.test(type)
      ? [levelOk ? `LINK-${card!.level}` : null, `ATK ${stat(card!.atk)}`]
      : [levelOk ? (/xyz/i.test(type) ? `Rank ${card!.level}` : `Lv ${card!.level}`) : null, `ATK ${stat(card!.atk)}`, `DEF ${stat(card!.def)}`]
    ).filter(Boolean).join(" · ")
    : (card ? "" : `#${passcode}`);
  const nameText = nameLines.map((line, i) => `<text x="120" y="${60 + i * 24}" class="n">${escapeXml(line)}</text>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 348" width="240" height="348" role="img" aria-label="${escapeXml(name)}">`
    + `<style>text{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;text-anchor:middle}.n{font-size:19px;font-weight:700;fill:#f4e3ad}.t{font-size:12px;fill:#c9b57a}.s{font-size:14px;font-weight:600;fill:#f4e3ad}.f{font-size:10px;letter-spacing:2px;fill:#8a7a4a}</style>`
    + `<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#16213e"/><stop offset="1" stop-color="#0a0f1f"/></linearGradient></defs>`
    + `<rect width="240" height="348" rx="12" fill="url(#bg)"/>`
    + `<rect x="7" y="7" width="226" height="334" rx="8" fill="none" stroke="#c9a54a" stroke-width="2"/>`
    + `<rect x="15" y="15" width="210" height="318" rx="5" fill="none" stroke="#c9a54a" stroke-opacity="0.35"/>`
    + nameText
    + `<line x1="40" y1="${68 + (nameLines.length - 1) * 24}" x2="200" y2="${68 + (nameLines.length - 1) * 24}" stroke="#c9a54a" stroke-opacity="0.6"/>`
    + `<text x="120" y="190" class="t">${typeLines.map((line, i) => `<tspan x="120" dy="${i === 0 ? 0 : 16}">${escapeXml(line)}</tspan>`).join("")}</text>`
    + (stats ? `<text x="120" y="290" class="s">${escapeXml(stats)}</text>` : "")
    + `<text x="120" y="320" class="f">DUELCAM</text>`
    + `</svg>`;
}

/**
 * Card images for the DuelCam Activity. An `<img>` in Discord's iframe cannot send the Activity Bearer and has no Clerk
 * cookie, so this path needs no session (proxy.ts lets GET /discord/* through only while DISCORD_ACTIVITY_ENABLED=1).
 * Same disk cache as /api/cards/:passcode/image. Only a known card (artwork, catalog or engine card) may cause an upstream
 * fetch, in the Activity's own fetch bucket; misses are remembered. Alias art comes from the engine card file. 404 when off.
 * With DISCORD_ACTIVITY_CARD_ART=0 it never reads or fetches card art: it draws an original text/stat SVG from the catalog.
 */
export async function GET(request: Request, { params }: { params: Promise<{ passcode: string }> }) {
  if (!isDiscordActivityEnabled()) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { passcode } = await params;
  if (isDiscordActivityCardArtEnabled()) return cardImageResponse(request, passcode, async () => undefined, true);
  if (!/^\d{1,10}$/.test(passcode) || Number(passcode) <= 0) return NextResponse.json({ error: "Invalid card passcode" }, { status: 400 });
  return new Response(placeholderSvg(Number(passcode)), {
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}
