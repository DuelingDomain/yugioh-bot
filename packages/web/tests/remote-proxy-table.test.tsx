// @vitest-environment jsdom
import { act, cleanup, createEvent, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createFieldCalibration } from "@yugidraft/vision";
import type { RemoteActionProposal, RemoteRoom } from "@yugidraft/shared/remote";
import * as remoteRoom from "../src/components/remote/ui/use-remote-room";
import * as watcher from "../src/components/remote/field-watcher";
import * as scanReview from "../src/components/remote/phone/scan-review";
import * as videoHub from "../src/components/remote/ui/video-hub";
import { RemoteTableScreen } from "../src/components/remote/ui/table";
import { clearZoneGrid, fieldGridCells, projectCell, publishZoneGrid } from "../src/lib/remote/zone-grid";
import { applyTap, tapRoom } from "./tap-room-fixture";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); act(clearZoneGrid); });

const calibration = createFieldCalibration([{ x: .08, y: .08 }, { x: .92, y: .08 }, { x: .92, y: .92 }, { x: .08, y: .92 }], { playerSide: "bottom", mirrored: false });
const center = (zone: string) => projectCell(fieldGridCells("normal", calibration).find(cell => cell.zone === zone)!, calibration).center;

it("saves a drag of a controlled card as a layout with no log dot, and a drop on a free zone as one real move", async () => {
  let room: RemoteRoom = { ...tapRoom(), lastEventAt: Date.now(), startedAt: Date.now() };
  // The other player owns the card that my seat controls.
  room.state.seats[0].twin.push({ ref: "given", cardId: 46986414, name: "Dark Magician", zone: "monster", slot: 3, faceUp: true, position: "attack", ownerSeat: 1 });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { value: () => undefined, configurable: true });
  const sent: RemoteActionProposal[] = [];
  const action = vi.fn(async (proposal: RemoteActionProposal) => { sent.push(proposal); return room = applyTap(room, proposal); });
  vi.spyOn(remoteRoom, "useRemoteRoom").mockImplementation(() => ({ room, action, operation: vi.fn() } as unknown as remoteRoom.RoomController));
  vi.spyOn(watcher, "AutoFieldWatcher").mockReturnValue(<></>);
  vi.spyOn(scanReview, "PhoneScanReview").mockReturnValue(<></>);
  vi.spyOn(videoHub, "VideoHubProvider").mockImplementation(({ children }) => <>{children}</>);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600, x: 0, y: 0, toJSON: () => null });
  publishZoneGrid({ ownSeat: 0, format: "normal", calibration, placed: true, tracks: [] });
  const slug = room.slug, view = render(<RemoteTableScreen slug={slug} hybridEnabled={false} />);
  // My camera has no picture here; the proxy shows all the same.
  const card = () => within(screen.getByTestId("feed-0")).getByTestId("proxy-card");
  const drag = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    for (const [type, at] of [["pointerDown", from], ["pointerMove", to], ["pointerUp", to]] as const) {
      const event = createEvent[type](card(), { bubbles: true, button: 0 });
      Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true }, clientX: { value: at.x * 1000 }, clientY: { value: at.y * 600 } });
      await act(async () => { fireEvent(card(), event); });
    }
    await act(async () => { view.rerender(<RemoteTableScreen slug={slug} hybridEnabled={false} />); });
  };
  const dot = () => screen.getAllByRole("button", { name: /log/i }).map(button => button.innerHTML).join();
  const quiet = dot();
  await drag(center("M3"), { x: .5, y: .12 });
  expect(sent).toEqual([{ type: "twin.layout", actorSeat: 0, seat: 0, cardRef: "given", layout: { x: expect.closeTo(.5, 2), y: expect.any(Number) } }]);
  expect(room.state.proxyLayouts?.["0:given"]).toBeDefined();
  expect(dot()).toBe(quiet);

  await drag({ x: .5, y: room.state.proxyLayouts!["0:given"].y! }, center("M2"));
  expect(sent.slice(1)).toEqual([expect.objectContaining({ type: "twin.move", seat: 0, cardRef: "given", zone: "monster", slot: 2 }), { type: "twin.layout", actorSeat: 0, seat: 0, cardRef: "given", layout: null }]);
  expect(room.state.proxyLayouts).toBeUndefined();
  expect(dot()).not.toBe(quiet);
});
