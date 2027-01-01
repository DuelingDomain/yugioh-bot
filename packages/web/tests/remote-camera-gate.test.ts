// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "@yugidraft/shared/db";
import { createRemoteDuelService } from "@yugidraft/shared/services";

const mocks = vi.hoisted(() => ({ db: undefined as unknown as InstanceType<typeof Database>, userId: 101 }));
vi.mock("@/lib/db", () => ({ getDb: () => mocks.db }));
vi.mock("@/lib/web-access", () => ({ requireWebAccess: async () => ({ ok: true, userId: mocks.userId, userName: `P${mocks.userId}`, discordUserId: null, source: "website" }) }));
vi.mock("@/lib/notify", () => ({ broadcaster: { tournament: vi.fn() } }));
vi.mock("@/lib/remote/phone-server", () => ({ cleanupPhones: async () => undefined, startCleanup: () => {}, removeQuitPhones: async () => undefined, retryPhoneSchema: () => true, cameraModes: () => [], phoneRoster: () => [] }));

beforeEach(() => {
  vi.stubEnv("REMOTE_DUELS", "1"); vi.stubEnv("DISCORD_GUILD_ID", "gate"); vi.stubEnv("WS_INTERNAL_URL", ""); vi.stubEnv("E2E_AUTH", "");
  mocks.db = new Database(":memory:"); migrate(mocks.db);
  for (const id of [101, 102]) mocks.db.prepare("insert into users(id,username,discord_user_id,display_name) values(?,?,?,?)").run(id, `p${id}`, `9000000000000000${id}`, `P${id}`);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); mocks.db.close(); });

it("lets Ready and Start through only with a live camera, and makes a ready player not ready when the camera stays gone", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { remoteMutation } = await import("@/lib/remote-duels");
  const cameras = await import("../app/api/remote/[slug]/cameras/route");
  const service = createRemoteDuelService(mocks.db, { openingRoll: false });
  const slug = service.create({ gameId: "ygo", seatCount: 2, solo: false, format: "normal", guildId: "gate", userId: 101, displayName: "P101" }).slug;
  service.join(slug, "gate", 102, "P102");
  const context = { params: Promise.resolve({ slug }) };
  const request = (body: unknown) => new Request("http://test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const as = async (userId: number, operation: "ready" | "start", body: unknown = {}) => {
    mocks.userId = userId;
    const response = await remoteMutation(request(body), context, operation);
    return { status: response.status, body: await response.json() };
  };
  const beat = async (userId: number, live: boolean, hidden = false) => { mocks.userId = userId; return (await cameras.POST(request({ live, tab: `tab-of-${userId}`, hidden }), context)).json(); };

  // A direct request without a camera is refused.
  expect(await as(101, "ready", { ready: true })).toMatchObject({ status: 409, body: { code: "CAMERA_REQUIRED" } });
  await beat(101, true); await beat(102, true);
  expect((await as(101, "ready", { ready: true })).status).toBe(200);
  expect((await as(102, "ready", { ready: true })).status).toBe(200);

  // P102's camera stops. A short gap changes nothing; after the grace the seat is not ready and shows "Camera off".
  vi.advanceTimersByTime(5_000);
  await beat(101, true);
  expect((await beat(102, false)).off).toEqual([]);
  expect(service.get(slug, "gate", 101).seats[1]!.ready).toBe(true);
  vi.advanceTimersByTime(11_000);
  expect(await beat(101, true)).toMatchObject({ live: [0], off: [1] });
  expect(service.get(slug, "gate", 101).seats[1]!.ready).toBe(false);

  // Also a ready seat cannot be started around: the server names who is missing.
  service.ready(slug, "gate", 102, true);
  expect(await as(101, "start")).toMatchObject({ status: 409, body: { code: "CAMERA_MISSING", error: "Waiting for P102's camera." } });
  await beat(102, true);

  // A background tab can report only once a minute: its "live" keeps the seat ready and startable.
  await beat(102, true, true);
  vi.advanceTimersByTime(60_000);
  expect(await beat(101, true)).toMatchObject({ live: [0, 1], off: [] });
  expect(service.get(slug, "gate", 101).seats[1]!.ready).toBe(true);

  // An explicit loss: Start is refused at once, and Ready stays for the grace.
  expect((await beat(102, false)).live).toEqual([0]);
  expect(await as(101, "start")).toMatchObject({ status: 409, body: { code: "CAMERA_MISSING" } });
  expect(service.get(slug, "gate", 101).seats[1]!.ready).toBe(true);
  await beat(101, true);
  await beat(102, true);
  expect((await as(101, "start")).status).toBe(200);
});
