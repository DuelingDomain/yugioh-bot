// packages/web/tests/discord-activity-card-art.test.ts
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "@yugidraft/shared/db";

const getDb = vi.fn();
vi.mock("@/lib/db", () => ({ getDb }));
const cardImageResponse = vi.fn();
vi.mock("@/lib/card-image-response", () => ({ cardImageResponse }));

let db: Database.Database;
let cacheDir = "";
const upstream = vi.fn();

async function activity(passcode: string) {
  const { GET } = await import("../app/discord/cards/[passcode]/image/route");
  return GET(new Request(`http://localhost/discord/cards/${passcode}/image`), { params: Promise.resolve({ passcode }) });
}

describe("GET /discord/cards/[passcode]/image with DISCORD_ACTIVITY_CARD_ART", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    cacheDir = mkdtempSync(join(tmpdir(), "activity-card-art-"));
    vi.stubEnv("CARD_IMAGE_CACHE_DIR", cacheDir);
    vi.stubEnv("DISCORD_ACTIVITY_ENABLED", "1");
    vi.stubEnv("DISCORD_ACTIVITY_CLIENT_ID", "1577473754873864333");
    vi.stubEnv("DISCORD_ACTIVITY_CLIENT_SECRET", "activity-test-secret");
    vi.stubGlobal("fetch", upstream);
    db = new Database(":memory:"); migrate(db); getDb.mockReturnValue(db);
    cardImageResponse.mockResolvedValue(new Response("official art", { headers: { "Content-Type": "image/jpeg" } }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(cacheDir, { recursive: true, force: true });
    db.close();
  });

  const insertCard = (id: number, name: string) => db.prepare(`insert into card_catalog
    (ygoprodeck_id,name,type,frame_type,atk,def,attribute,level,image_url,image_url_small,card_sets_json,cached_at)
    values (?,?,'Effect Monster','effect',2500,2100,'DARK',7,'full','small','[]','now')`).run(id, name);

  const insertRaw = (id: number, name: string, type: string, atk: number | null, def: number | null, level: number | null, attribute: string | null) =>
    db.prepare(`insert into card_catalog
    (ygoprodeck_id,name,type,frame_type,atk,def,attribute,level,image_url,image_url_small,card_sets_json,cached_at)
    values (?,?,?,'x',?,?,?,?,'full','small','[]','now')`).run(id, name, type, atk, def, attribute, level);
  const placeholder = async (id: number) => {
    vi.stubEnv("DISCORD_ACTIVITY_CARD_ART", "0");
    return (await activity(String(id))).text();
  };

  it("stays 404 when the Activity is off, even with the card art switch at 0", async () => {
    vi.stubEnv("DISCORD_ACTIVITY_ENABLED", "0"); vi.stubEnv("DISCORD_ACTIVITY_CARD_ART", "0");
    expect((await activity("5405694")).status).toBe(404);
    expect(cardImageResponse).not.toHaveBeenCalled();
  });

  it("draws an escaped text and stat placeholder without art, disk or upstream access at 0", async () => {
    vi.stubEnv("DISCORD_ACTIVITY_CARD_ART", "0");
    insertCard(5405694, `Dragon <b> & "Co" 'x'`);
    const response = await activity("5405694");
    const svg = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/svg+xml; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Content-Security-Policy")).toBe("default-src 'none'; style-src 'unsafe-inline'");
    expect(svg).toContain('viewBox="0 0 240 348"');
    expect(svg).toContain("Dragon &lt;b&gt; &amp; &quot;Co&quot; &#39;x&#39;");
    expect(svg).not.toMatch(/<b>|"Co"|'x'/);
    expect(svg).toContain("Effect Monster · DARK");
    expect(svg).toContain("ATK 2500");
    expect(svg).toContain("DEF 2100");
    expect(svg).toContain("DUELCAM");
    expect(upstream).not.toHaveBeenCalled();
    expect(cardImageResponse).not.toHaveBeenCalled();
    expect(readdirSync(cacheDir)).toEqual([]);
  });

  it("wraps a long name onto at most three lines", async () => {
    vi.stubEnv("DISCORD_ACTIVITY_CARD_ART", "0");
    insertCard(1234, "Blue-Eyes Ultimate Dragon of the Eternal Lightning Storm Realm Beyond");
    const svg = await (await activity("1234")).text();
    expect(svg.match(/class="n"/g)).toHaveLength(3);
    expect(svg).toContain("…");
  });

  it("resolves an alternate artwork ID to its card at 0", async () => {
    vi.stubEnv("DISCORD_ACTIVITY_CARD_ART", "0");
    insertCard(81480460, "Barrel Dragon");
    insertCard(81480461, "Alt Row Name");
    db.prepare("insert into card_artworks (card_id,artwork_id,image_url,image_url_small,is_main) values (81480460, ?, 'full', 'small', ?)").run(81480460, 1);
    db.prepare("insert into card_artworks (card_id,artwork_id,image_url,image_url_small,is_main) values (81480460, ?, 'full', 'small', ?)").run(81480461, 0);
    const svg = await (await activity("81480461")).text();
    expect(svg).toContain("Barrel Dragon");
    expect(svg).not.toContain("Alt Row Name");
  });

  it("serves a generic placeholder for an unknown or unreadable passcode at 0", async () => {
    vi.stubEnv("DISCORD_ACTIVITY_CARD_ART", "0");
    const unknown = await activity("12345678");
    expect(unknown.status).toBe(200);
    expect(unknown.headers.get("Content-Type")).toBe("image/svg+xml; charset=utf-8");
    expect(await unknown.text()).toContain("Card #12345678");
    getDb.mockImplementation(() => { throw new Error("database unavailable"); });
    const broken = await activity("12345678");
    expect(broken.status).toBe(200);
    expect(await broken.text()).toContain("Card #12345678");
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(["../etc", "abc", "0", "12345678901", "-5"])("rejects passcode %s with 400 at 0", async passcode => {
    vi.stubEnv("DISCORD_ACTIVITY_CARD_ART", "0");
    expect((await activity(passcode)).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([undefined, "1"])("delegates to the card image response when the switch is %s", async value => {
    if (value !== undefined) vi.stubEnv("DISCORD_ACTIVITY_CARD_ART", value);
    else delete process.env.DISCORD_ACTIVITY_CARD_ART;
    const response = await activity("5405694");
    expect(await response.text()).toBe("official art");
    expect(cardImageResponse).toHaveBeenCalledWith(expect.any(Request), "5405694", expect.any(Function), true);
  });

  it("shows a Spell/Trap card without monster stats", async () => {
    insertRaw(10, "Pot of Greed", "Normal Spell", null, null, null, null);
    const svg = await placeholder(10);
    expect(svg).toContain("Normal Spell");
    expect(svg).not.toMatch(/ATK|DEF|Lv/);
  });

  it("shows a Link monster with LINK rating and no DEF or Lv", async () => {
    insertRaw(11, "Link Thing", "Link Monster", 2300, null, 3, "DARK");
    const svg = await placeholder(11);
    expect(svg).toContain("ATK 2300");
    expect(svg).toContain("LINK-3");
    expect(svg).not.toMatch(/DEF|Lv/);
  });

  it("shows an Xyz monster with Rank and no Lv", async () => {
    insertRaw(12, "Xyz Thing", "XYZ Monster", 2500, 2000, 4, "LIGHT");
    const svg = await placeholder(12);
    expect(svg).toContain("Rank 4");
    expect(svg).toContain("ATK 2500 · DEF 2000");
    expect(svg).not.toContain("Lv");
  });

  it("shows ? for unknown or negative monster stats, never -2", async () => {
    insertRaw(13, "Question Monster", "Effect Monster", -2, -2, 4, "EARTH");
    insertRaw(14, "Null Monster", "Effect Monster", null, null, 4, "EARTH");
    for (const id of [13, 14]) {
      const svg = await placeholder(id);
      expect(svg).toContain("ATK ?");
      expect(svg).toContain("DEF ?");
      expect(svg).not.toContain("-2");
    }
  });

  it("wraps a long type line onto two tspans", async () => {
    insertRaw(15, "Long Type", "Synchro Pendulum Effect Monster", 2500, 2000, 8, "LIGHT");
    const svg = await placeholder(15);
    const type = svg.match(/<text x="120" y="190" class="t">(.*?)<\/text>/)![1];
    const lines = [...type.matchAll(/<tspan[^>]*>(.*?)<\/tspan>/g)].map(m => m[1]);
    expect(lines).toHaveLength(2);
    expect(lines.every(line => Array.from(line).length <= 26)).toBe(true);
    expect(lines.join(" ")).toContain("Synchro Pendulum Effect Monster");
  });
});
