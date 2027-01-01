// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFieldCalibration } from "@yugidraft/vision";
import type { RemoteRoom, TwinCard } from "@yugidraft/shared/remote";
import { projectFieldZone } from "../src/lib/remote/field-legality";
import { facingEmzOccupant } from "../src/components/remote/ui/model";
import { zonePlacement } from "../src/components/remote/ui/zone-placement";
import { TapModeChip } from "../src/components/remote/ui/tap-mode-banner";
import { Feed } from "../src/components/remote/ui/feed";
import { FeedCardsProvider } from "../src/components/remote/ui/feed-cards";
import { clearZoneGrid, publishZoneGrid } from "../src/lib/remote/zone-grid";
import * as videoHub from "../src/components/remote/ui/video-hub";
import { tapRoom } from "./tap-room-fixture";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  act(clearZoneGrid);
});

describe("Fix #1 — projectFieldZone stops silent same-row displacement", () => {
  it("abstains when an observed legal M-slot or S-slot is occupied by a live twin instead of shunting", () => {
    const monster = { type: "Effect Monster", frameType: "effect" };
    const spell = { type: "Spell Card", race: "Continuous" };
    const m3Occupied = projectFieldZone({ zone: "M3", facts: monster, twins: [{ ref: "live-m3", zone: "monster", slot: 3 }] });
    expect(m3Occupied.zone).toBeUndefined();
    expect(m3Occupied.reason).toMatch(/Main Monster Zone 3 is occupied/i);

    const s3Occupied = projectFieldZone({ zone: "S3", facts: spell, twins: [{ ref: "live-s3", zone: "spell-trap", slot: 3 }] });
    expect(s3Occupied.zone).toBeUndefined();
    expect(s3Occupied.reason).toMatch(/Spell\/Trap Zone 3 is occupied/i);
  });

  it("abstains for occupied face-down M/S cards instead of silently shunting", () => {
    const m3Down = projectFieldZone({ zone: "M3", faceDown: true, twins: [{ ref: "live-m3", zone: "monster", slot: 3 }] });
    expect(m3Down.zone).toBeUndefined();
    expect(m3Down.reason).toMatch(/occupied/i);

    const s2Down = projectFieldZone({ zone: "S2", faceDown: true, twins: [{ ref: "live-s2", zone: "spell-trap", slot: 2 }] });
    expect(s2Down.zone).toBeUndefined();
    expect(s2Down.reason).toMatch(/occupied/i);
  });

  it("preserves explicit type-driven row corrections, self-ref updates, and token-in-cell handling", () => {
    // Spell detected in M3 with S3 occupied still corrects to the nearest free S-row slot with an explicit `moved` label.
    const spellInM3 = projectFieldZone({ zone: "M3", facts: { type: "Spell Card" }, twins: [{ ref: "s3", zone: "spell-trap", slot: 3 }] });
    expect(spellInM3.zone).toBe("S2");
    expect(spellInM3.moved).toBe("Spell → S2");

    // Self-ref update stays in M3.
    const selfUpdate = projectFieldZone({ zone: "M3", facts: { type: "Effect Monster" }, twins: [{ ref: "self", zone: "monster", slot: 3 }], ref: "self" });
    expect(selfUpdate.zone).toBe("M3");

    // Token in M3 does not push the card out of M3 so tokenClash can prompt the player.
    const tokenInM3 = projectFieldZone({ zone: "M3", facts: { type: "Effect Monster" }, twins: [{ ref: "tok", zone: "monster", slot: 3, token: { atk: 1000 } }] });
    expect(tokenInM3.zone).toBe("M3");
  });
});

describe("Fix #3 — Feed 180° local rotation", () => {
  it("rotates <video> visually by 180deg, aligns proxies, and inverts pointer clicks exactly once to raw camera coordinates", () => {
    const calibration = createFieldCalibration([{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 }], { playerSide: "bottom", mirrored: false });
    publishZoneGrid({ ownSeat: 0, format: "normal", calibration, placed: true, tracks: [] });
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const source = { local: true, attach: vi.fn(() => () => undefined) };
    vi.spyOn(videoHub, "useVideoHub").mockReturnValue({
      sourceFor: (s: number) => s === 0 ? source : null,
      setFrozen: vi.fn(),
      phones: [],
      trackedAt: () => undefined,
      trackedCards: () => [],
      trackedCalibration: () => calibration,
      peek: vi.fn(),
      readBoard: vi.fn(),
      tapMode: false,
      cameraId: "cam-0",
      trafficStats: vi.fn(async () => []),
      publishFieldTracks: vi.fn(),
      cameraOn: true,
    } as unknown as ReturnType<typeof videoHub.useVideoHub>);
    vi.spyOn(videoHub, "useFieldBacks").mockReturnValue([]);
    vi.spyOn(videoHub, "useTapSeat").mockReturnValue(false);
    vi.spyOn(videoHub, "usePeerVision").mockReturnValue(undefined);

    const onPoint = vi.fn();
    const onBegin = vi.fn(() => 1);
    const proxyCard: TwinCard = { ref: "px-1", cardId: 46986414, name: "Dark Magician", zone: "monster", slot: 1, faceUp: true, position: "attack", ownerSeat: 1 };

    const { container } = render(
      <FeedCardsProvider seats={[{ twin: [proxyCard] }, { twin: [] }]} info={() => undefined}>
        <Feed
          seat={0}
          name="Player 1"
          you={true}
          rotated={true}
          health={{ q: "good", label: "Good", detail: "" }}
          marks={[]}
          reticles={[]}
          onBegin={onBegin}
          onPoint={onPoint}
          onMiss={vi.fn()}
          onSearch={vi.fn()}
          onSelect={vi.fn()}
          onAdd={vi.fn()}
          onReset={vi.fn()}
          holdSelection={false}
          emptyText="No camera"
        />
      </FeedCardsProvider>
    );

    const video = container.querySelector("video")!;
    expect(video.style.transform).toBe("rotate(180deg)");
    expect(video.getAttribute("data-rotated")).toBe("true");

    // Simulate a 1000x500 feed box with matching video dimensions.
    const cam = screen.getByTestId("feed-0");
    Object.defineProperty(cam, "clientWidth", { value: 1000, configurable: true });
    Object.defineProperty(cam, "clientHeight", { value: 500, configurable: true });
    Object.defineProperty(video, "videoWidth", { value: 1000, configurable: true });
    Object.defineProperty(video, "videoHeight", { value: 500, configurable: true });
    vi.spyOn(cam, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 1000, bottom: 500, width: 1000, height: 500, x: 0, y: 0, toJSON: () => null });
    act(() => { fireEvent(video, new Event("loadedmetadata")); });

    // Click at screen (0.25, 0.30) -> raw camera coordinates must be inverted once to (0.75, 0.70).
    fireEvent.click(cam, { clientX: 250, clientY: 150 });
    expect(onBegin).toHaveBeenCalledWith(0, expect.objectContaining({ x: expect.closeTo(0.75, 4), y: expect.closeTo(0.70, 4) }));
    expect(onPoint).toHaveBeenCalledWith(0, expect.closeTo(0.75, 4), expect.closeTo(0.70, 4), expect.anything());
  });
});

describe("Fix #4 — TapModeChip sync hold wording", () => {
  it("renders 'Waiting for owner to sync' during sync hold and normal Tap mode text otherwise", () => {
    const view = render(<TapModeChip name="Kaiba" syncing={true} />);
    expect(screen.getByTestId("feed-tap-tag").textContent).toBe("Waiting for owner to sync");
    view.rerender(<TapModeChip name="Kaiba" syncing={false} />);
    expect(screen.getByTestId("feed-tap-tag").textContent).toBe("Tap mode — auto-detect off");
  });
});

describe("Fix #5b — EMZ occupancy aligned with facing-seat pairs", () => {
  function roomWithSeats(count: 2 | 3 | 4, mySeat: number): RemoteRoom {
    const base = tapRoom();
    const seats = Array.from({ length: count }, (_, seat) => ({
      ...base.state.seats[seat % base.state.seats.length],
      seat,
      twin: [] as TwinCard[],
    }));
    return { ...base, mySeat, state: { ...base.state, seats } };
  }

  it("checks only the facing seat in 2-way, 3-way (seat 2 unpaired), and 4-way (0↔1, 2↔3)", () => {
    const emzCard = (ref: string, slot: number, ownerSeat?: number): TwinCard => ({
      ref, cardId: 1000, name: "Linkuriboh", zone: "extra-monster", slot, faceUp: true, position: "attack",
      ...(ownerSeat !== undefined ? { ownerSeat } : {}),
    });

    // 2-way: seat 0 e1 blocked by seat 1 slot 2 (ordinary or proxy), allowed when seat 1 is in slot 1.
    const r2 = roomWithSeats(2, 0);
    r2.state.seats[1].twin.push(emzCard("opp-emz2", 2));
    expect(facingEmzOccupant(r2.state.seats, 0, 1)?.card.ref).toBe("opp-emz2");
    expect(() => zonePlacement(r2, { seat: 0, key: "e1", cardId: 46986414, name: "Dark Magician", faceUp: true, anotherCopy: true }, "new-1")).toThrow(/shared Extra Monster Zone is occupied/);
    expect(() => zonePlacement(r2, { seat: 0, key: "e2", cardId: 46986414, name: "Dark Magician", faceUp: true, anotherCopy: true }, "new-2")).not.toThrow();

    // 3-way: seat 0 ↔ seat 1 block each other, but unpaired seat 2 is NEVER blocked by seat 0 or seat 1.
    const r3 = roomWithSeats(3, 2);
    r3.state.seats[0].twin.push(emzCard("s0-emz1", 1), emzCard("s0-emz2", 2));
    r3.state.seats[1].twin.push(emzCard("s1-emz1", 1), emzCard("s1-emz2", 2));
    expect(facingEmzOccupant(r3.state.seats, 2, 1)).toBeUndefined();
    expect(facingEmzOccupant(r3.state.seats, 2, 2)).toBeUndefined();
    expect(() => zonePlacement(r3, { seat: 2, key: "e1", cardId: 46986414, name: "Dark Magician", faceUp: true, anotherCopy: true }, "s2-e1")).not.toThrow();
    expect(() => zonePlacement(r3, { seat: 2, key: "e2", cardId: 46986414, name: "Dark Magician", faceUp: true, anotherCopy: true }, "s2-e2")).not.toThrow();

    // 4-way: seat 2 ↔ seat 3 only; seat 0/1 occupancy does NOT block seat 2, while seat 3 proxy/ordinary in slot 2 DOES block seat 2 e1.
    const r4 = roomWithSeats(4, 2);
    r4.state.seats[0].twin.push(emzCard("s0-emz2", 2));
    r4.state.seats[1].twin.push(emzCard("s1-emz2", 2));
    expect(facingEmzOccupant(r4.state.seats, 2, 1)).toBeUndefined();
    expect(() => zonePlacement(r4, { seat: 2, key: "e1", cardId: 46986414, name: "Dark Magician", faceUp: true, anotherCopy: true }, "s2-ok")).not.toThrow();

    r4.state.seats[3].twin.push(emzCard("s3-proxy-emz2", 2, 2));
    expect(facingEmzOccupant(r4.state.seats, 2, 1)?.card.ref).toBe("s3-proxy-emz2");
    expect(() => zonePlacement(r4, { seat: 2, key: "e1", cardId: 46986414, name: "Dark Magician", faceUp: true, anotherCopy: true }, "s2-blocked")).toThrow(/shared Extra Monster Zone is occupied/);
  });
});

it("uses only a fitting neighbour under a straddled card when its centre cell is occupied", () => {
  const twins = [{ ref: "other", zone: "monster", slot: 4 }];
  const facts = { type: "Effect Monster" };
  expect(projectFieldZone({ zone: "M4", facts, twins, adjacent: "M5" }).zone).toBe("M5");
  expect(projectFieldZone({ zone: "M4", facts, twins, adjacent: "S4" }).zone).toBeUndefined();
  expect(projectFieldZone({ zone: "S4", facts, twins }).zone).toBeUndefined();
});
