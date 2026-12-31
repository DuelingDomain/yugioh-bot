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

const { SetupHelpProvider } = await import("@/components/remote/ui/setup-help/setup-help");
const { SetupCoach } = await import("@/components/remote/ui/setup-help/setup-coach");
const { SeatSetupHelp } = await import("@/components/remote/ui/setup-help/seat-help");
const { stageText } = await import("@/lib/remote/setup-help");

const sent: unknown[] = [];
beforeEach(() => {
  sent.length = 0; state.phones = []; state.help = []; localStorage.clear(); sessionStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return Response.json({ ok: true }); }));
  Element.prototype.scrollIntoView = () => undefined;
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const room = (ready = false) => ({ slug: "ABC123", solo: false, status: "lobby", mySeat: 0, seats: [
  { seat: 0, userId: 101, displayName: "Yugi", ready, deck: null }, { seat: 1, userId: 102, displayName: "Kaiba", ready: false, deck: null },
] }) as unknown as RemoteRoom;
const view = (camera: boolean, cardCheck: boolean, ready = false) => <SetupHelpProvider room={room(ready)} setup={{ kind: "webcam", camera, cardCheck }}>
  <SetupCoach />
  <SeatSetupHelp seat={1} name="Kaiba" />
</SetupHelpProvider>;
const step = () => screen.getByTestId("setup-coach").getAttribute("data-step");

it("walks a new player from the webcam page to Ready, and lets them help the other seat in one click", async () => {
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
  // The camera stops after the picture: my own step goes back, the stage gets the same words, and 1 answers that tip.
  state.help = [{ seat: 0, step: "allow", problem: "blocked", since: Date.now(), cam: "blocked", browser: "chrome", asked: null, muted: false, hasMutes: false,
    tip: { ref: 7, id: "allow-camera", fromSeat: 1, fromUserId: 102, at: Date.now(), reply: null } }];
  ui.rerender(view(true, false));
  expect(step()).toBe("allow");
  expect(screen.getByTestId("setup-instruction").textContent).toContain("press Try again on the webcam page");
  expect(stageText({ step: "allow", problem: "blocked" }, "chrome")?.body).toContain("Try again on the webcam page");
  expect(screen.getByTestId("setup-tip").textContent).toContain("Tip from Kaiba");
  await act(async () => { fireEvent.keyDown(document.body, { key: "1" }); });
  expect(sent).toContainEqual({ reply: "fixed", of: 7 });
  // A newer tip replaces it while Fixed has the focus: the focus stays on the tip, and the old button answers nothing.
  const old = screen.getByTestId("setup-tip-fixed");
  old.focus();
  state.help = [{ ...state.help[0]!, tip: { ...state.help[0]!.tip!, ref: 8 } }];
  ui.rerender(view(true, false));
  expect(document.activeElement).toBe(screen.getByTestId("setup-tip"));
  await act(async () => { fireEvent.click(old); });
  expect(sent).not.toContainEqual({ reply: "fixed", of: 8 });
  await act(async () => { fireEvent.click(screen.getByTestId("setup-tip-fixed")); });
  expect(sent).toContainEqual({ reply: "fixed", of: 8 });
  // The tip goes away while it has the focus: the focus moves to the help button.
  screen.getByTestId("setup-tip-fixed").focus();
  state.help = [];
  ui.rerender(view(true, false));
  expect(document.activeElement).toBe(screen.getByTestId("setup-help"));
  await act(async () => { fireEvent.click(screen.getByTestId("setup-next")); });
  expect(step()).toBe("deck");
  await act(async () => { fireEvent.keyDown(document.body, { key: "n" }); });
  expect(step()).toBe("ready");
  expect(sent).toContainEqual({ at: "ready", problem: null });
  await act(async () => { fireEvent.click(screen.getByTestId("setup-help")); });
  expect(sent).toContainEqual({ ask: true });
  ui.rerender(view(true, false, true));
  expect(step()).toBe("done");
  expect(localStorage.getItem("dd-setup-help:v1:101")).toBe("1");

  // The other seat: what is wrong, the steps, and a ready-made tip.
  state.help = [{ seat: 1, step: "allow", problem: "blocked", since: Date.now(), cam: "blocked", browser: "firefox", asked: Date.now(), tip: null, muted: false, hasMutes: false }];
  ui.rerender(view(true, false, true));
  expect(screen.getByTestId("setup-status-1").textContent).toBe("Camera blocked in the browser");
  expect(screen.getByTestId("setup-request-1").textContent).toContain("Kaiba asks for setup help");
  fireEvent.click(screen.getByTestId("setup-open-1"));
  await act(async () => { fireEvent.click(screen.getByTestId("setup-send-allow-camera")); });
  expect(sent).toContainEqual({ tip: "allow-camera", to: 1 });
  // Escape and Close help give the focus back to the Help button.
  fireEvent.keyDown(screen.getByTestId("setup-panel-1"), { key: "Escape" });
  expect(screen.queryByTestId("setup-panel-1")).toBeNull();
  expect(document.activeElement).toBe(screen.getByTestId("setup-open-1"));
  fireEvent.click(screen.getByTestId("setup-open-1"));
  fireEvent.click(screen.getByTestId("setup-panel-close"));
  expect(document.activeElement).toBe(screen.getByTestId("setup-open-1"));
});
