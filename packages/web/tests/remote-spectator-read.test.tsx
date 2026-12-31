// @vitest-environment jsdom
// A person who watches over the relay (Discord Activity) clicks a card on a camera: the real page and reader code, with a fake model.
import Database from "better-sqlite3";
import { migrate } from "@yugidraft/shared/db";
import { createRemoteDuelService } from "@yugidraft/shared/services";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { RoomController } from "@/components/remote/ui/use-remote-room";

const model = vi.hoisted(() => ({ create: vi.fn(), recognize: vi.fn(), dispose: vi.fn() }));
vi.mock("@yugidraft/vision", async original => ({
  ...await original<typeof import("@yugidraft/vision")>(),
  createRecognizer: model.create, loadHybridCatalog: async () => ({ entries: [] }),
}));
// The relay viewer: one picture of seat 0 (jsdom has no video decoder).
vi.mock("@/lib/remote/ws-video-viewer", () => {
  const track = {
    attachedElements: [] as HTMLVideoElement[], isLocal: false, kind: "video",
    attach(element: HTMLVideoElement) {
      Object.defineProperties(element, { videoWidth: { value: 1280, configurable: true }, videoHeight: { value: 720, configurable: true }, readyState: { value: 4, configurable: true } });
      element.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 360 }) as DOMRect;
      this.attachedElements.push(element);
    },
    detach() { this.attachedElements.length = 0; },
  };
  return { isWebRtcAvailable: () => false, WsVideoViewer: class {
    state = "disconnected"; connected = false;
    async connect() { this.state = "connected"; this.connected = true; }
    refreshNeed() {}
    feeds() { return [{ seat: 0, video: track }]; }
    publisher() { return { userId: 101 }; }
    dispose() {}
  } };
});

const read = (tier: "sure" | "low match") => ({ candidates: [{ cardId: "dm", score: .9 }], tier, quality: { detected: true, sharpness: 200 }, detectedCard: { kind: "face-up", quad: [{ x: .4, y: .3 }, { x: .6, y: .3 }, { x: .6, y: .7 }, { x: .4, y: .7 }], confidence: 1, partial: false }, timingsMs: { total: 1 }, backend: "wasm" });

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("a spectator's click on a camera is read in their own browser, loaded on the first click, and never told as certain when weak", async () => {
  const db = new Database(":memory:"); migrate(db);
  db.exec("insert into users(id,username,display_name) values (101,'a','Alice'),(102,'b','Bob'),(103,'c','Carol'),(104,'d','Dan')");
  const service = createRemoteDuelService(db);
  const { slug } = service.create({ guildId: "g", userId: 101, displayName: "Alice", gameId: "ygo", seatCount: 2, visibility: "public" });
  const room = { ...service.spectate(slug, "g", 103), status: "active" as const, startedAt: Date.now() };
  const three = service.create({ guildId: "g", userId: 101, displayName: "Alice", gameId: "ygo", seatCount: 3, visibility: "public" });
  service.join(three.slug, "g", 102, "Bob"); service.join(three.slug, "g", 104, "Dan");
  const threeRoom = { ...service.spectate(three.slug, "g", 103), status: "active" as const, startedAt: Date.now() };
  db.close();

  const asked: { method: string; url: string }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    asked.push({ method: init?.method ?? "GET", url: String(url) });
    return String(url).endsWith("yugioh-index.meta.json") ? Response.json({ entries: [{ cardId: "dm", passcode: 46986414, name: "Dark Magician" }] }) : Response.json({ error: "Not found" }, { status: 404 });
  }));
  vi.stubGlobal("createImageBitmap", async () => ({ close() {} }));
  Element.prototype.scrollTo = () => undefined;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage() {} } as unknown as CanvasRenderingContext2D);
  model.create.mockReturnValue({ warmup: async () => undefined, recognize: model.recognize, dispose: model.dispose });
  model.recognize.mockResolvedValue(read("sure"));

  const { SpectatorScreen } = await import("@/components/remote/ui/spectator-table");
  const page = render(<SpectatorScreen ctl={{} as RoomController} room={room} />);
  const camera = await waitFor(() => { const video = page.getByTestId("feed-0").querySelector("video"); expect(video?.videoWidth).toBe(1280); return video!.parentElement!; });
  expect(model.create).not.toHaveBeenCalled();
  const before = asked.length;

  await act(async () => { fireEvent.click(camera, { clientX: 320, clientY: 180 }); });
  await waitFor(() => expect(screen.getByTestId("popover-name").textContent).toBe("Dark Magician"));
  expect(model.create).toHaveBeenCalledTimes(1);

  // A weak read is told as a doubt, and opens no card.
  model.recognize.mockResolvedValue(read("low match"));
  await act(async () => { fireEvent.keyDown(document, { key: "Escape" }); });
  await waitFor(() => expect(screen.queryByTestId("card-popover")).toBeNull());
  await act(async () => { fireEvent.click(camera, { clientX: 320, clientY: 180 }); });
  await waitFor(() => expect(screen.getByTestId("spectator-note").textContent).toContain("Not sure about that card. It could be Dark Magician."));
  expect(screen.queryByTestId("card-popover")).toBeNull();
  // Nothing was written to the table.
  expect(asked.slice(before).filter(request => request.method !== "GET" && request.url.includes("/api/remote"))).toEqual([]);

  page.unmount();
  await waitFor(() => expect(model.dispose).toHaveBeenCalled());

  // On a 3 player table every tile says whose camera it is, with the life points.
  const table = render(<SpectatorScreen ctl={{} as RoomController} room={threeRoom} />);
  expect((await table.findByTestId("cd-tile-tag-0")).textContent).toContain("Alice");
  expect(table.getByTestId("cd-tile-tag-2").textContent).toContain("8,000");
}, 30_000);
