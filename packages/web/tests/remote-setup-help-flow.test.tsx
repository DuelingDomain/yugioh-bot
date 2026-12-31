// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import type { SetupView } from "@/lib/remote/setup-help";

const state = vi.hoisted(() => ({ phones: [] as { seat: number; kind: string; paired: boolean; expiresAt: number }[], help: [] as SetupView[] }));
vi.mock("@/components/remote/ui/video-hub", () => ({ useVideoHub: () => ({
  phones: state.phones, rosterReady: true, manual: () => false, health: () => ({ label: "Good" }), sourceFor: () => null,
}) }));
vi.mock("@/components/remote/ui/companion-camera", () => ({ companionCameraMode: () => true }));
vi.mock("swr", () => ({ default: () => ({ data: { help: state.help, modes: [] }, mutate: async () => undefined }) }));

const { noteRosterRead } = await import("@/components/remote/ui/roster-age");
const { SetupHelpProvider } = await import("@/components/remote/ui/setup-help/setup-help");
const { SetupCoach } = await import("@/components/remote/ui/setup-help/setup-coach");
const { SeatSetupStatus } = await import("@/components/remote/ui/setup-help/seat-status");
const { LobbyChecklist, EMPTY_SETUP } = await import("@/components/remote/ui/lobby-checklist");

const sent: unknown[] = [];
const faults: boolean[] = [];
beforeEach(() => {
  sent.length = 0; state.phones = []; state.help = []; localStorage.clear(); sessionStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return Response.json({ ok: true }); }));
  Element.prototype.scrollIntoView = () => undefined;
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const room = (ready = false) => ({ slug: "ABC123", solo: false, status: "lobby", mySeat: 0, seats: [
  { seat: 0, userId: 101, displayName: "Yugi", ready, deck: null }, { seat: 1, userId: 102, displayName: "Kaiba", ready: false, deck: null },
] }) as unknown as RemoteRoom;
const onFault = (fault: boolean) => { faults.push(fault); };
const view = (camera: boolean, cardCheck: boolean, ready = false) => <SetupHelpProvider room={room(ready)} setup={{ kind: "webcam", camera, cardCheck }} coached onCameraFault={onFault}>
  <SetupCoach />
  <SeatSetupStatus seat={1} />
</SetupHelpProvider>;
const step = () => screen.getByTestId("setup-coach").getAttribute("data-step");
const other = (patch: Partial<SetupView>): SetupView => ({ seat: 1, step: "allow", problem: null, long: false, minutes: 0, cam: null, browser: null, ...patch });

it("walks a new player from the webcam page to Ready, and shows the other seat's step and fault without a button", async () => {
  const ui = render(view(false, false));
  expect(step()).toBe("open");
  expect(screen.getByTestId("setup-instruction").textContent).toContain("Press Use webcam");

  state.phones = [{ seat: 0, kind: "desktop", paired: false, expiresAt: Date.now() + 120_000 }];
  ui.rerender(view(false, false));
  expect(screen.getByTestId("setup-coach").getAttribute("data-problem")).toBe("waiting-page");
  state.phones = [{ seat: 0, kind: "desktop", paired: true, expiresAt: 0 }];
  ui.rerender(view(false, false));
  expect(step()).toBe("picture");
  ui.rerender(view(true, false));
  expect(step()).toBe("aim");
  // The camera stops after the picture: my own step goes back.
  state.help = [{ seat: 0, step: "allow", problem: "blocked", long: false, minutes: 0, cam: "blocked", browser: "chrome" }];
  ui.rerender(view(true, false));
  expect(step()).toBe("allow");
  expect(screen.getByTestId("setup-instruction").textContent).toContain("press Try again on the webcam page");
  // The lobby hears it too, so the camera gate agrees with what the table reads.
  expect(faults.at(-1)).toBe(true);
  // The camera page is fixed: the picture stops and comes back while the roster still says "blocked" (a hidden lobby
  // reads slowly). The picture is newer, so the old fault does not count and the gate hears the camera again.
  ui.rerender(view(false, false));
  expect(faults.at(-1)).toBe(true);
  ui.rerender(view(true, false));
  expect(faults.at(-1)).toBe(false);
  expect(step()).toBe("aim");
  // A fault that is read after the picture counts, until the read itself is old.
  state.help = [];
  ui.rerender(view(true, false));
  state.help = [{ seat: 0, step: "allow", problem: "blocked", long: false, minutes: 0, cam: "blocked", browser: "chrome" }];
  ui.rerender(view(true, false));
  expect(faults.at(-1)).toBe(true);
  noteRosterRead("ABC123", Date.now() - 11_000);
  ui.rerender(view(true, false));
  expect(faults.at(-1)).toBe(false);
  noteRosterRead("ABC123");
  state.help = [];
  ui.rerender(view(true, false));
  expect(faults.at(-1)).toBe(false);
  await act(async () => { fireEvent.click(screen.getByTestId("setup-next")); });
  expect(step()).toBe("deck");
  await act(async () => { fireEvent.keyDown(document.body, { key: "n" }); });
  expect(step()).toBe("ready");
  expect(sent).toContainEqual({ at: "ready", problem: null });
  ui.rerender(view(true, false, true));
  expect(step()).toBe("done");
  expect(localStorage.getItem("dd-setup-help:v1:101")).toBe("1");

  // The other seat: the step, then a fault with what they must do, then a long wait.
  const card = () => screen.getByTestId("setup-status-1");
  state.help = [other({})];
  ui.rerender(view(true, false, true));
  expect(card().textContent).toContain("Step 1 of 3: Camera");
  expect(card().getAttribute("data-tone")).toBe("ok");
  state.help = [other({ problem: "blocked" })];
  ui.rerender(view(true, false, true));
  expect(card().textContent).toContain("Browser blocks the camera");
  expect(card().textContent).toContain("They must allow it in the address bar.");
  expect(card().getAttribute("data-tone")).toBe("bad");
  state.help = [other({ step: "aim", long: true, minutes: 2 })];
  ui.rerender(view(true, false, true));
  expect(card().textContent).toContain("No change for 2 min");
  expect(card().textContent).toContain("They must show a face-up card to the camera.");
  expect(card().getAttribute("data-tone")).toBe("wait");
  expect(card().textContent).toContain("Step 2 of 3: Camera check");
  // The website checklist, which the player reads about themselves, names the same three steps.
  cleanup();
  render(<LobbyChecklist setup={EMPTY_SETUP} ready={false} blocked={false} busy={false} userId={101} mySeat={0} deckName={null} onReady={() => undefined} />);
  expect([1, 2, 3].map(n => screen.getByTestId(`lobby-step-${n}`).querySelector("b")!.textContent)).toEqual(["Camera", "Camera check", "Deck and Ready"]);
});
