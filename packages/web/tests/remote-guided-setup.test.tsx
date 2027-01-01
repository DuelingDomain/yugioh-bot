// @vitest-environment jsdom
import React, { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ygoModule, type RemoteRoom } from "@yugidraft/shared/remote";

const navMocks = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  askInstance: vi.fn(),
  createPracticeTable: vi.fn(),
  mutate: vi.fn(async () => undefined),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: navMocks.replace, push: navMocks.push }),
}));

vi.mock("swr", () => ({
  default: () => ({ data: undefined, mutate: vi.fn() }),
  mutate: navMocks.mutate,
}));

vi.mock("../src/components/activity/instance-client", () => ({
  askInstance: navMocks.askInstance,
  wantsToWatch: () => false,
}));

vi.mock("../src/components/activity/activity-shell", () => ({
  ActivityFooter: () => <footer data-testid="activity-footer" />,
  useActivitySession: () => ({
    instanceId: "inst-1",
    channelId: "chan-1",
    guildId: "guild-1",
    user: { id: 42, displayName: "Yugi" },
    openExternal: vi.fn(),
    openInvite: vi.fn(async () => true),
    publicOrigin: "https://duelingdomain.com",
  }),
}));

vi.mock("../src/components/remote/ui/create", async original => {
  const actual = await original<typeof import("../src/components/remote/ui/create")>();
  return {
    ...actual,
    createPracticeTable: navMocks.createPracticeTable,
  };
});

import { GuidedSetupCoach, readGuidedQuery } from "../src/components/remote/ui/GuidedSetupCoach";
import { ActivityLaunchPad } from "../src/components/activity/launch-pad";
import { PracticeLobby } from "../src/components/remote/ui/practice-lobby";
import * as lobbyParts from "../src/components/remote/ui/lobby-parts";
import { SettingsTab } from "../src/components/remote/ui/drawer-settings";
import { VideoHubProvider } from "../src/components/remote/ui/video-hub";
import { SOLO_PRACTICE } from "../src/components/remote/ui/create";
import type { RoomController } from "../src/components/remote/ui/use-remote-room";
import {
  markDuelcamSetupCompleted,
  readCameraRotation,
  readDuelcamSetup,
} from "../src/lib/remote/duelcam-setup";
import { setActivityRuntime } from "../src/lib/activity/runtime";
import { tapRoom } from "./tap-room-fixture";

const practiceRoom = (change: Partial<RemoteRoom> = {}): RemoteRoom => {
  const base = tapRoom();
  return {
    ...base,
    ...SOLO_PRACTICE,
    seats: [{ ...base.seats[0], userId: 42 }],
    state: ygoModule.initialState({ seatCount: 1 }),
    lastEventAt: Date.now(),
    startedAt: null,
    status: "lobby",
    ...change,
  };
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, "", "/");
  navMocks.replace.mockReset();
  navMocks.push.mockReset();
  navMocks.askInstance.mockReset();
  navMocks.createPracticeTable.mockReset();
  navMocks.mutate.mockClear();
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ devices: [], phones: [], modes: [] })),
  );
});

afterEach(() => {
  cleanup();
  setActivityRuntime(null);
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState({}, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("readGuidedQuery", () => {
  it("parses guided flag and allows only safe same-origin relative returnTo paths", () => {
    expect(readGuidedQuery("?guided=1&returnTo=%2Fdiscord%2Fremote%2Fchan-abc")).toEqual({
      guided: true,
      returnTo: "/discord/remote/chan-abc",
    });
    expect(readGuidedQuery("guided=true&returnTo=%2Fduels%2Fremote%2Fslug-1%3Fview%3D1")).toEqual({
      guided: true,
      returnTo: "/duels/remote/slug-1?view=1",
    });
    expect(readGuidedQuery("?guided=1&returnTo=%2Fdiscord")).toEqual({
      guided: true,
      returnTo: "/discord",
    });
  });

  it("blocks open redirects and disallowed paths in returnTo", () => {
    for (const bad of [
      "https://evil.com/discord/remote/abc",
      "http://evil.com",
      "//evil.com/discord",
      "/\\evil.com/discord",
      "javascript:alert(1)",
      "/api/secret",
      "discord/remote/abc",
    ]) {
      expect(readGuidedQuery(`?guided=1&returnTo=${encodeURIComponent(bad)}`)).toEqual({
        guided: true,
        returnTo: null,
      });
    }
    expect(readGuidedQuery("")).toEqual({ guided: false, returnTo: null });
  });
});

describe("GuidedSetupCoach", () => {
  function Harness({
    initialZones = false,
    initialCard = null,
    returnTo = "/discord/remote/channel-table",
    onReturnToChannel = vi.fn(),
    onStayInPractice = vi.fn(),
  }: {
    initialZones?: boolean;
    initialCard?: string | null;
    returnTo?: string | null;
    onReturnToChannel?: () => void;
    onStayInPractice?: () => void;
  }) {
    const [rotated, setRotated] = useState(false);
    const [zonesReady, setZonesReady] = useState(initialZones);
    const [testedCardName, setTestedCardName] = useState<string | null>(initialCard);
    return (
      <>
        <GuidedSetupCoach
          userId={42}
          cameraLive={true}
          cameraKey="cam-main"
          cameraLabel="Logitech Brio"
          rotated180={rotated}
          onToggleRotate180={() => setRotated(r => !r)}
          zonesReady={zonesReady}
          onOpenZonesSetup={() => setZonesReady(true)}
          testedCardName={testedCardName}
          returnTo={returnTo}
          onReturnToChannel={onReturnToChannel}
          onStayInPractice={onStayInPractice}
        />
        <button type="button" data-testid="simulate-card-read" onClick={() => setTestedCardName("Dark Magician")}>
          Simulate Card
        </button>
      </>
    );
  }

  it("does not let the Ready tab complete an unvisited setup", () => {
    render(<Harness />);
    expect(screen.getByTestId("guided-step-4")).toBeDisabled();
    fireEvent.click(screen.getByTestId("guided-step-4"));
    expect(readDuelcamSetup(42).duelcamSetupCompleted).toBe(false);
    expect(screen.getByTestId("guided-setup-coach")).toHaveAttribute("data-step", "1");
    fireEvent.click(screen.getByTestId("guided-next"));
    expect(screen.getByTestId("guided-step-3")).toBeDisabled();
    fireEvent.click(screen.getByTestId("guided-skip-zones"));
    expect(screen.getByTestId("guided-step-4")).toBeDisabled();
    fireEvent.click(screen.getByTestId("guided-skip-card"));
    expect(readDuelcamSetup(42).duelcamSetupCompleted).toBe(true);
  });

  it("walks through all 4 steps, persists rotation and completion per user, and returns to channel", () => {
    const onReturn = vi.fn();
    const onStay = vi.fn();
    render(<Harness onReturnToChannel={onReturn} onStayInPractice={onStay} />);

    expect(screen.getByTestId("guided-setup-coach")).toHaveAttribute("data-step", "1");
    expect(screen.getByTestId("guided-step-1")).toHaveAttribute("aria-current", "step");

    // Step 1: Rotate 180° and advance
    const rotateBtn = screen.getByTestId("guided-rotate-180");
    expect(rotateBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(rotateBtn);
    expect(rotateBtn).toHaveAttribute("aria-pressed", "true");
    expect(readCameraRotation(42, "cam-main", "Logitech Brio")).toBe(true);

    fireEvent.click(screen.getByTestId("guided-next"));
    expect(screen.getByTestId("guided-setup-coach")).toHaveAttribute("data-step", "2");

    // Step 2: Align zones and advance
    fireEvent.click(screen.getByTestId("guided-align-zones"));
    fireEvent.click(screen.getByTestId("guided-next"));
    expect(screen.getByTestId("guided-setup-coach")).toHaveAttribute("data-step", "3");

    // Step 3: Tap card test
    fireEvent.click(screen.getByTestId("simulate-card-read"));
    expect(screen.getByTestId("guided-card-verified")).toHaveTextContent("Identified: Dark Magician");
    fireEvent.click(screen.getByTestId("guided-next"));

    // Step 4: Summary + persisted completion per user
    expect(screen.getByTestId("guided-setup-coach")).toHaveAttribute("data-step", "4");
    expect(screen.getByTestId("guided-summary")).toHaveTextContent("Logitech Brio");
    expect(screen.getByTestId("guided-summary")).toHaveTextContent("Rotated 180°");
    expect(screen.getByTestId("guided-summary")).toHaveTextContent("Aligned & saved");
    expect(readDuelcamSetup(42)).toMatchObject({
      duelcamSetupCompleted: true,
      playsWithoutZones: false,
    });
    // Per-user isolation: another user is untouched
    expect(readDuelcamSetup(99).duelcamSetupCompleted).toBe(false);

    fireEvent.click(screen.getByTestId("guided-finish-duel"));
    expect(onReturn).toHaveBeenCalledTimes(1);
    expect(onStay).not.toHaveBeenCalled();
  });

  it("supports blank-mat Tap-mode escape hatch, skipping card test, and staying in practice sandbox", () => {
    const onStay = vi.fn();
    render(<Harness onStayInPractice={onStay} />);

    // Jump to step 2
    fireEvent.click(screen.getByTestId("guided-step-2"));
    expect(screen.getByTestId("guided-setup-coach")).toHaveAttribute("data-step", "2");

    // Escape hatch: No printed zones — play with Tap mode
    fireEvent.click(screen.getByTestId("guided-skip-zones"));
    expect(screen.getByTestId("guided-setup-coach")).toHaveAttribute("data-step", "3");

    // Skip card test
    fireEvent.click(screen.getByTestId("guided-skip-card"));
    expect(screen.getByTestId("guided-setup-coach")).toHaveAttribute("data-step", "4");

    expect(screen.getByTestId("guided-summary")).toHaveTextContent("Tap mode (no zones)");
    expect(readDuelcamSetup(42)).toMatchObject({
      duelcamSetupCompleted: true,
      playsWithoutZones: true,
    });

    fireEvent.click(screen.getByTestId("guided-stay-practice"));
    expect(onStay).toHaveBeenCalledTimes(1);
  });
});

describe("ActivityLaunchPad channel routing", () => {
  it("opens the same channel lobby on first launch and relaunch with setup unfinished", async () => {
    const answer = { table: { slug: "chan-table", status: "lobby" } };
    navMocks.askInstance.mockResolvedValue(answer);
    navMocks.createPracticeTable.mockResolvedValue({ slug: "solo-setup-1" });
    for (const launch of [1, 2]) {
      const view = render(<ActivityLaunchPad />);
      await waitFor(() => expect(navMocks.replace).toHaveBeenCalledTimes(launch));
      expect(navMocks.replace).toHaveBeenLastCalledWith("/discord/remote/chan-table");
      expect(navMocks.mutate).toHaveBeenCalledWith("activity:presence", answer, { revalidate: false });
      view.unmount();
    }
    expect(navMocks.createPracticeTable).not.toHaveBeenCalled();
  });

  it("keeps an active channel duel instead of creating a practice session", async () => {
    navMocks.askInstance.mockResolvedValue({ table: { slug: "running", status: "active" } });
    render(<ActivityLaunchPad />);
    await waitFor(() => expect(navMocks.replace).toHaveBeenCalledWith("/discord/remote/running"));
    expect(navMocks.createPracticeTable).not.toHaveBeenCalled();
  });

  it("routes a returning user straight to the voice channel table with zero friction", async () => {
    markDuelcamSetupCompleted(42);
    navMocks.askInstance.mockResolvedValue({ table: { slug: "chan-table" } });

    render(<ActivityLaunchPad />);

    await waitFor(() => {
      expect(navMocks.replace).toHaveBeenCalledWith("/discord/remote/chan-table");
    });
    expect(navMocks.createPracticeTable).not.toHaveBeenCalled();
  });

  it("does not intercept when the player has a running duel elsewhere", async () => {
    navMocks.askInstance.mockResolvedValue({ elsewhere: { slug: "other-duel" } });

    render(<ActivityLaunchPad />);

    expect(await screen.findByTestId("activity-elsewhere")).toBeInTheDocument();
    expect(navMocks.createPracticeTable).not.toHaveBeenCalled();
    expect(navMocks.replace).not.toHaveBeenCalled();
  });
});

describe("PracticeLobby guided mode", () => {
  it("auto-starts immediately when ?guided=1 is present even for a first-time user", async () => {
    window.history.replaceState({}, "", "/discord/remote/solo-1?guided=1&returnTo=%2Fdiscord%2Fremote%2Fchan-1");
    const cameraSpy = vi.spyOn(lobbyParts, "CameraStep").mockReturnValue(<p>Camera step</p>);
    const operation = vi.fn(async () => true);
    const ctl = { operation, busy: false, realtime: "Connected" } as unknown as RoomController;

    render(<PracticeLobby room={practiceRoom()} ctl={ctl} />);

    expect(screen.getByTestId("practice-starting")).toBeInTheDocument();
    expect(cameraSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(operation).toHaveBeenCalledWith("start"));
  });
});

describe("SettingsTab Run Guided Setup again", () => {
  it("resets duelcamSetupCompleted and invokes onRunGuidedSetup", async () => {
    markDuelcamSetupCompleted(42);
    expect(readDuelcamSetup(42).duelcamSetupCompleted).toBe(true);

    const onRunGuidedSetup = vi.fn();
    const onClose = vi.fn();
    const room = practiceRoom({ status: "active", startedAt: Date.now() });
    const setup = {
      room,
      isAdmin: false,
      collecting: false,
      onCameraOff: vi.fn(),
      onFeedbackPref: vi.fn(),
    } as any;

    render(
      <VideoHubProvider room={room}>
        <SettingsTab room={room} voice={null} setup={setup} onRunGuidedSetup={onRunGuidedSetup} onClose={onClose} />
      </VideoHubProvider>,
    );

    const btn = screen.getByTestId("run-guided-setup");
    await act(async () => {
      fireEvent.click(btn);
    });

    expect(readDuelcamSetup(42).duelcamSetupCompleted).toBe(false);
    expect(onRunGuidedSetup).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    expect(screen.queryByTestId("auto-piles-toggle")).toBeNull();
    fireEvent.click(screen.getByTestId("zone-grid-toggle"));
    // Automatic Graveyard and Banished tracking needs the zones, so its switch shows with them: off until the player turns it on in this browser.
    const piles = screen.getByRole("switch", { name: "Track GY and banished cards automatically" });
    expect(piles).toHaveAttribute("aria-checked", "false");
    fireEvent.click(piles);
    expect(piles).toHaveAttribute("aria-checked", "true");
    expect(localStorage.getItem("dd-remote-auto-piles")).toBe("1");
    fireEvent.click(piles);
    expect(localStorage.getItem("dd-remote-auto-piles")).toBe("0");
  });

  it("resets duelcamSetupCompleted and navigates to a fresh Solo Practice ?guided=1 table when no callback is provided", async () => {
    markDuelcamSetupCompleted(42);
    const navigate = vi.fn();
    setActivityRuntime({
      publicOrigin: "https://duelingdomain.com",
      navigate,
      openExternal: vi.fn(),
    });
    navMocks.createPracticeTable.mockResolvedValue({ slug: "solo-rerun-9" });

    const room = practiceRoom({ slug: "active-duel", status: "active", startedAt: Date.now() });
    const setup = {
      room,
      isAdmin: false,
      collecting: false,
      onCameraOff: vi.fn(),
      onFeedbackPref: vi.fn(),
    } as any;

    render(
      <VideoHubProvider room={room}>
        <SettingsTab room={room} voice={null} setup={setup} />
      </VideoHubProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId("run-guided-setup"));
    });

    expect(readDuelcamSetup(42).duelcamSetupCompleted).toBe(false);
    await waitFor(() => {
      expect(navMocks.createPracticeTable).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenCalledWith(
        "/discord/remote/solo-rerun-9?guided=1&returnTo=%2Fdiscord%2Fremote%2Factive-duel",
        {},
      );
    });
  });
});

it("shows a recoverable guided-setup error when practice creation fails", async () => {
  navMocks.createPracticeTable.mockRejectedValueOnce(new Error("Practice unavailable"));
  const room = practiceRoom({ status: "active", startedAt: Date.now() });
  render(<VideoHubProvider room={room}><SettingsTab room={room} voice={null} setup={{ room, isAdmin: false, collecting: false, onCameraOff: vi.fn(), onFeedbackPref: vi.fn() }} /></VideoHubProvider>);
  await act(async () => { fireEvent.click(screen.getByTestId("run-guided-setup")); });
  expect(screen.getByRole("alert")).toHaveTextContent("Practice unavailable");
  expect(screen.getByTestId("run-guided-setup")).toBeEnabled();
});
