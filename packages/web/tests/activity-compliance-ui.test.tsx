// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { RemoteRoom } from "@yugidraft/shared/remote";

// The camera pages and the lobby panel render without a camera, a server or a video hub.
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("swr", () => ({ default: () => ({ data: undefined, mutate: vi.fn() }) }));
vi.mock("@/lib/remote/phone-capture", async original => {
  const real = await original<typeof import("@/lib/remote/phone-capture")>();
  class PhoneCamera { subscribe = () => () => undefined; getSnapshot = () => real.initialPhoneState; connect = vi.fn(async () => undefined); dispose = vi.fn(); }
  return { ...real, PhoneCamera };
});
vi.mock("@/lib/remote/camera-device-client", () => ({
  claimDevice: vi.fn(), forgetDevice: vi.fn(), previewLink: vi.fn(() => new Promise(() => undefined)), readCameraId: () => "", readDevice: () => null,
  rememberDevice: vi.fn(), saveCameraId: vi.fn(), startDevice: vi.fn(), stopPair: vi.fn(),
}));
vi.mock("@/lib/remote/keep-alive", () => ({ holdWebLock: () => () => undefined, workerInterval: () => () => undefined }));
vi.mock("../src/components/remote/ui/video-hub", () => ({ useVideoHub: () => ({ manual: () => false, phones: [], sourceFor: () => null, health: () => ({ label: "" }) }) }));
vi.mock("../src/components/remote/ui/companion-camera", () => ({
  companionCameraMode: () => true,
  useCompanionCamera: () => ({ pair: undefined, source: null, live: false, busy: false, error: "", opened: { expiresAt: Date.now() + 60_000 }, setOpened: vi.fn(), open: vi.fn(), stop: vi.fn() }),
}));
vi.mock("../src/components/remote/ui/recognizer", () => ({ cardReaderInstalled: async () => false, detectCards: vi.fn(), prewarmRecognizer: vi.fn() }));

import { ActivityFooter, type ActivitySession } from "../src/components/activity/activity-shell";
import { ActivityActions } from "../src/components/activity/activity-table";
import { PRIVACY_URL, TERMS_URL } from "../src/components/auth/legal-links";
import LobbyCameraPreview from "../src/components/remote/ui/lobby-camera-preview";
import { DesktopCameraPage } from "../src/components/remote/desktop-camera/desktop-camera-page";
import { PhoneCameraPage } from "../src/components/remote/phone/camera-page";

afterEach(cleanup);
const MAT = "Point your camera at your play mat, not your face.";

it("shows the disclaimer with the Privacy and Terms links in the Activity footer", () => {
  render(<ActivityFooter />);
  expect(screen.getByText(/unofficial fan-made tabletop companion/)).toBeVisible();
  expect(screen.getByRole("link", { name: "Privacy" })).toHaveAttribute("href", "https://duelingdomain.com/privacy");
  expect(screen.getByRole("link", { name: "Terms" })).toHaveAttribute("href", "https://duelingdomain.com/terms");
});

it("opens Privacy and Terms outside Discord from the table's More menu", () => {
  const openExternal = vi.fn();
  const session = { instanceId: "i-1", publicOrigin: "https://app.example", openExternal, openInvite: vi.fn(async () => true) } as unknown as ActivitySession;
  render(<ActivityActions variant="bar" slug="legal-menu" voiceTable session={session} />);
  for (const [testId, url] of [["activity-privacy", PRIVACY_URL], ["activity-terms", TERMS_URL]] as const) {
    fireEvent.click(screen.getByTestId("activity-more"));
    fireEvent.click(screen.getByTestId(testId));
    expect(openExternal).toHaveBeenLastCalledWith(url);
    expect(screen.queryByTestId("activity-menu")).toBeNull();
  }
  expect(openExternal).toHaveBeenCalledTimes(2);
});

it("tells a waiting DuelCam player to click Start camera on the camera page", () => {
  const room = { slug: "cam-copy", mySeat: 0, createdBy: 16, solo: true, seatCount: 2, status: "lobby", state: { match: { bestOf: 1 } },
    seats: [{ seat: 0, userId: 16, displayName: "Smoke", ready: false }] } as unknown as RemoteRoom;
  render(<LobbyCameraPreview room={room} mode="webcam" onModeChange={vi.fn()} />);
  const panel = screen.getByTestId("activity-webcam-panel");
  expect(panel).toHaveAttribute("data-state", "waiting");
  expect(panel).toHaveTextContent("The camera page opens outside Discord. Click Start camera there, and allow the camera if your browser asks.");
  expect(panel.textContent).not.toMatch(/workaround|bypass|unlock/i);
});

it("asks both camera pages to point at the play mat", () => {
  render(<DesktopCameraPage slug="mat-desk" />);
  expect(screen.getByTestId("desktop-camera-mat-only")).toHaveTextContent(MAT);
  cleanup();
  render(<PhoneCameraPage slug="mat-phone" />);
  expect(screen.getByTestId("phone-mat-only")).toHaveTextContent(MAT);
});
