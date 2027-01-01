// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectionState } from "livekit-client";
import type { RemoteRoom } from "@yugidraft/shared/remote";

const hub = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock("../src/components/remote/ui/video-hub", () => ({ useVideoHub: () => hub.current }));
import { PhoneLost } from "../src/components/remote/phone/phone-lost";
import { usePhonePair } from "../src/components/remote/phone/pairing";

// The real hub for the tests of the hub itself. Loaded here: on a busy machine the import alone can pass a test's time limit.
const real = await vi.importActual<typeof import("../src/components/remote/ui/video-hub")>("../src/components/remote/ui/video-hub");

const phone = { id: "first", seat: 0, userId: 101, paired: true, mode: "video", kind: "phone" as const };
const room = { slug: "t", status: "active", mySeat: 0, seats: [], phoneCameraAllowed: true } as unknown as RemoteRoom;
const video = (picture: boolean, phones = [phone]) => ({ phones, phoneMode: () => true, connection: ConnectionState.Connected,
  sourceFor: () => picture ? {} : null, health: () => ({ label: "" }), refreshPhones: async () => undefined, useWebcam: vi.fn(), manual: () => false, clearPhoneScan: () => undefined });
const table = (value: RemoteRoom, seat = 0) => <><div data-testid={`feed-box-${seat}`} /><PhoneLost room={value} seat={seat} name="Alice" active /></>;

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("shows the card on my camera after 3 s with no phone picture, keeps it through a new QR, and removes it with the picture", async () => {
  vi.useFakeTimers();
  hub.current = video(false);
  const view = render(table(room));
  act(() => { vi.advanceTimersByTime(2_900); });
  expect(screen.queryByTestId("phone-lost")).toBeNull();
  act(() => { vi.advanceTimersByTime(200); });
  expect(screen.getByTestId("phone-lost").textContent).toContain("Phone camera stopped.Unlock your phone.");

  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ code: "ABCD2345", token: "a.b", expiresAt: Date.now() + 300_000 })));
  await act(async () => { fireEvent.click(screen.getByTestId("phone-lost-qr")); });
  expect(screen.getByTestId("phone-pair-url").getAttribute("href")).toContain("/duels/remote/t/cam#pair=a.b");
  hub.current = video(false, [{ ...phone, id: "second", paired: false }]);
  view.rerender(table(room));
  expect(screen.getByTestId("phone-lost").textContent).toContain("Scan the new QR");

  hub.current = video(true, [{ ...phone, id: "second" }]);
  view.rerender(table(room));
  expect(screen.queryByTestId("phone-lost")).toBeNull();
  expect(screen.queryByTestId("phone-pair-dialog")).toBeNull();

  // A new code made elsewhere (Settings) drops the working phone. Nobody scans it: the card comes back.
  hub.current = video(false, [{ ...phone, id: "third", paired: false }]);
  view.rerender(table(room));
  act(() => { vi.advanceTimersByTime(3_100); });
  expect(screen.getByTestId("phone-lost").textContent).toContain("Scan the new QR");
});

it("offers no new QR without phoneCameraAllowed, and tells the others only whose camera stopped", () => {
  vi.useFakeTimers();
  hub.current = video(false);
  const { phoneCameraAllowed: _, ...denied } = room as RemoteRoom & { phoneCameraAllowed?: boolean };
  render(table(denied as RemoteRoom));
  act(() => { vi.advanceTimersByTime(3_100); });
  expect(screen.queryByTestId("phone-lost-qr")).toBeNull();
  expect(screen.getByTestId("phone-lost-webcam")).toBeTruthy();
  cleanup();

  // A first code that nobody scanned is not a stopped camera.
  hub.current = video(false, [{ ...phone, id: "new", paired: false }]);
  render(table(room));
  act(() => { vi.advanceTimersByTime(20_000); });
  expect(screen.queryByTestId("phone-lost")).toBeNull();
  cleanup();

  hub.current = video(false);
  render(table({ ...room, mySeat: 1 }));
  act(() => { vi.advanceTimersByTime(3_100); });
  expect(screen.getByTestId("phone-lost-0").textContent).toBe("Alice's camera stopped");
  expect(screen.queryByRole("button")).toBeNull();
});

it("does not call the saved camera choice ready while the first roster read fails", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  let latest!: ReturnType<typeof real.useVideoHub>;
  function Probe() { latest = real.useVideoHub(); return null; }
  render(<real.VideoHubProvider room={{ ...room, slug: "no-roster", solo: true }}><Probe /></real.VideoHubProvider>);
  await act(async () => { await new Promise(done => setTimeout(done, 50)); });
  expect(fetch).toHaveBeenCalled();
  expect(latest.rosterReady).toBe(false); // The table and the lobby start no webcam yet.

  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ phones: [], modes: [{ seat: 0, mode: "phone" }] })));
  await act(async () => { await latest.refreshPhones(); });
  expect(latest.rosterReady).toBe(true);
  expect(latest.phoneMode?.(0)).toBe(true);
});

it("a player without phone access waits no longer than before: a failed first read counts as read", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
  let latest!: ReturnType<typeof real.useVideoHub>;
  function Probe() { latest = real.useVideoHub(); return null; }
  const { phoneCameraAllowed: _, ...normal } = room as RemoteRoom & { phoneCameraAllowed?: boolean };
  render(<real.VideoHubProvider room={{ ...(normal as RemoteRoom), slug: "normal", status: "lobby", solo: true }}><Probe /></real.VideoHubProvider>);
  await vi.waitFor(() => expect(latest.rosterReady).toBe(true));
});

it("asking for a phone ends an older webcam start, also when the roster read then fails", async () => {
  const solo = { ...room, slug: "picked", status: "lobby", solo: true } as RemoteRoom;
  const methods: string[] = [];
  let down = false;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    methods.push(init?.method ?? "GET");
    if (init?.method === "POST") { down = true; return Response.json({ code: "ABCD2345", token: "a.b", expiresAt: Date.now() + 300_000 }); }
    return down ? new Response(null, { status: 503 }) : Response.json({ phones: [], modes: [] });
  }));
  let latest!: ReturnType<typeof real.useVideoHub>, pairing!: ReturnType<typeof usePhonePair>;
  function Pair() { pairing = usePhonePair(solo); return null; }
  function Probe() { latest = real.useVideoHub(); hub.current = latest as unknown as Record<string, unknown>; return <Pair />; }
  render(<real.VideoHubProvider room={solo}><Probe /></real.VideoHubProvider>);
  await vi.waitFor(() => expect(latest.rosterReady).toBe(true));
  const older = latest.enableCamera, pick = latest.cameraPick(); // As the table holds them while the permission check runs.
  await act(async () => { await pairing.issue(); });
  await act(async () => { await older(pick); });
  expect(methods).not.toContain("PATCH"); // The saved phone choice stays.
});
