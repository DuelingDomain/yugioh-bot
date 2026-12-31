// @vitest-environment jsdom
import { act, cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFieldCalibration } from "@yugidraft/vision";
import type { RemoteEvent, RemoteProxyLayout } from "@yugidraft/shared/remote";
import { describeEvent } from "@/components/remote/ui/describe";
import { FeedCards, FeedCardsProvider } from "@/components/remote/ui/feed-cards";
import type { TwinCard, ZoneKey } from "@/components/remote/ui/model";
import type { ProxyActions } from "@/components/remote/ui/proxy-overlay";
import { fieldGridCells, projectCell } from "@/lib/remote/zone-grid";

const W = 1000, H = 600;
const calibration = createFieldCalibration([{ x: .05, y: .05 }, { x: .95, y: .05 }, { x: .95, y: .95 }, { x: .05, y: .95 }], { playerSide: "bottom", mirrored: false });
const center = (zone: string) => projectCell(fieldGridCells("normal", calibration).find(cell => cell.zone === zone)!, calibration).center;
const proxy = (extra: Partial<TwinCard> = {}): TwinCard => ({ ref: "p", cardId: 7, name: "Kuriboh", zone: "monster", slot: 3, faceUp: true, position: "attack", ownerSeat: 0, ...extra }) as TwinCard;
const info = () => ({ id: 7, name: "Kuriboh", type: "Effect Monster", atk: 300, def: 200 }) as never;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", undefined);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: W, bottom: H, width: W, height: H, x: 0, y: 0, toJSON: () => null });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function table(over: { card?: Partial<TwinCard>; grid?: boolean; frozen?: boolean; noFrame?: boolean; rotated?: boolean; can?: boolean; layout?: RemoteProxyLayout; spectator?: boolean } = {}) {
  const calls = { can: () => over.can ?? true, open: vi.fn(), menu: vi.fn(), layout: vi.fn(async () => true as unknown), moves: vi.fn(() => [{ id: "position" as const, label: "Change to Defense", run: rotate }, { id: "return" as const, label: "Take back", run: vi.fn() }, { id: "grave" as const, label: "Send to GY", run: vi.fn() }, { id: "remove" as const, label: "Remove proxy", run: vi.fn() }]),
    canDrop: vi.fn((_seat: number, _card: TwinCard, key: ZoneKey) => key !== "m5"), drop: vi.fn(async () => true) } satisfies ProxyActions;
  const view = (layout = over.layout, card = over.card) => <FeedCardsProvider seats={[{ twin: [] }, { twin: [proxy(card)] }]} info={info} ownerName={() => "Yugi"} proxyLayouts={layout ? { "1:p": layout } : undefined} proxy={over.spectator ? undefined : calls}>
    <FeedCards seat={1} frame={over.noFrame ? null : { position: "absolute", left: 0, top: 0, width: W, height: H }} format="normal" read={() => over.grid === false ? undefined : calibration} frozen={over.frozen} rotated={over.rotated} /></FeedCardsProvider>;
  const shown = render(view());
  return { ...calls, show: (layout?: RemoteProxyLayout, card?: Partial<TwinCard>) => shown.rerender(view(layout, card)) };
}
const rotate = vi.fn();
const at = () => { const { left, top, width } = screen.getByTestId("feed-proxy").style; return { x: parseFloat(left) / 100, y: parseFloat(top) / 100, w: parseFloat(width) / 100 }; };
function pointer(type: "pointerDown" | "pointerMove" | "pointerUp", el: HTMLElement, x: number, y: number) {
  const event = createEvent[type](el, { bubbles: true, cancelable: true, button: 0 });
  Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true }, pointerType: { value: "mouse" }, clientX: { value: x * W }, clientY: { value: y * H } });
  fireEvent(el, event);
}
/** Drags from `from` to `to`; the browser's own click follows the lift. */
async function drag(el: HTMLElement, from: { x: number; y: number }, to: { x: number; y: number }) {
  pointer("pointerDown", el, from.x, from.y); pointer("pointerMove", el, (from.x + to.x) / 2, (from.y + to.y) / 2); pointer("pointerMove", el, to.x, to.y);
  await act(async () => { pointer("pointerUp", el, to.x, to.y); });
  fireEvent.click(el, { detail: 1 });
}
const card = () => screen.getByTestId("proxy-card");

it("puts a proxy on its zone, or in a row clear of the bars without a zone grid, also when frozen and with no picture", () => {
  table();
  expect(at().x).toBeCloseTo(center("M3").x, 2); expect(at().y).toBeCloseTo(center("M3").y, 2); expect(at().w).toBeGreaterThan(.08);
  cleanup();
  table({ grid: false, frozen: true, noFrame: true });
  expect(at()).toEqual({ x: .5, y: .7, w: .085 });
  expect(card().querySelector("img")).toHaveAttribute("src", expect.stringContaining("/7/image"));
  // A picture that does not load leaves the name on the card.
  fireEvent.error(card().querySelector("img")!);
  expect(screen.getByTestId("proxy-name")).toHaveTextContent("Kuriboh");
});

it("follows the synced place and size, turned with the picture, and is read-only for a spectator", () => {
  const { show } = table({ rotated: true, spectator: true });
  const normal = at().w;
  show({ x: .3, y: .4, scale: 1.5 });
  expect(at().x).toBeCloseTo(.7); expect(at().y).toBeCloseTo(.6); expect(at().w).toBeCloseTo(normal * 1.5);
  expect(screen.queryByTestId("proxy-tools")).toBeNull(); expect(screen.queryByTestId("proxy-resize")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});

it("saves a free drag once as a layout, keeps the place until the room shows it, and opens nothing", async () => {
  const { layout, drop, open, show } = table();
  await drag(card(), center("M3"), { x: .5, y: .82 });
  expect(layout).toHaveBeenCalledTimes(1);
  expect(layout).toHaveBeenCalledWith(1, expect.objectContaining({ ref: "p" }), { x: expect.closeTo(.5, 2), y: expect.closeTo(.82, 2) });
  expect(drop).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
  expect(at().y).toBeCloseTo(.82, 2);
  const saved = (layout.mock.calls as unknown[][])[0][2] as RemoteProxyLayout;
  show(saved); expect(at().y).toBeCloseTo(.82, 2);
  // The other player's later change is seen: nothing old is held.
  show({ x: .2, y: .3 }); expect(at().x).toBeCloseTo(.2);
});

it("lets go of the place at once when the save fails", async () => {
  const { layout } = table(); layout.mockResolvedValue(null);
  await drag(card(), center("M3"), { x: .5, y: .82 });
  expect(at().y).toBeCloseTo(center("M3").y, 2);
});

it("lights only the free zones of its row and makes a real move on a drop there", async () => {
  const { layout, drop } = table();
  const from = center("M3"), to = center("M2");
  pointer("pointerDown", card(), from.x, from.y); pointer("pointerMove", card(), to.x, to.y);
  expect(screen.getAllByTestId("proxy-target").map(node => node.dataset.target)).toEqual(["m1", "m2", "m4", "e1", "e2"]);
  expect(document.querySelector("[data-over]")).toHaveAttribute("data-target", "m2");
  await act(async () => { pointer("pointerUp", card(), to.x, to.y); });
  expect(drop).toHaveBeenCalledWith(1, expect.objectContaining({ ref: "p" }), "m2"); expect(layout).not.toHaveBeenCalled();
  expect(at().x).toBeCloseTo(to.x, 2);
});

it("drops the free place on its own zone and keeps the size", async () => {
  const { layout, drop } = table({ layout: { x: .5, y: .82, scale: 1.2 } });
  await drag(card(), { x: .5, y: .82 }, center("M3"));
  expect(layout).toHaveBeenCalledWith(1, expect.anything(), { scale: 1.2 }); expect(drop).not.toHaveBeenCalled();
});

it("keeps the size between a readable card and one and a half", async () => {
  const { layout, show } = table();
  const c = center("M3"), corner = { x: c.x + .05, y: c.y + .1 };
  await drag(screen.getByTestId("proxy-resize"), corner, { x: .95, y: .95 });
  expect(layout).toHaveBeenLastCalledWith(1, expect.anything(), { scale: 1.5 });
  show({ scale: 1.5 });
  await drag(screen.getByTestId("proxy-resize"), corner, { x: c.x + .001, y: c.y });
  expect(layout).toHaveBeenLastCalledWith(1, expect.anything(), { scale: .9 });
});

it("opens the inspector on a click and never lets the feed below read it", () => {
  const { open, layout, menu } = table(); const feed = vi.fn();
  document.body.addEventListener("click", feed);
  const c = center("M3");
  pointer("pointerDown", card(), c.x, c.y); pointer("pointerMove", card(), c.x + .003, c.y); pointer("pointerUp", card(), c.x + .003, c.y); fireEvent.click(card(), { detail: 1 });
  document.body.removeEventListener("click", feed);
  expect(open).toHaveBeenCalledTimes(1); expect(layout).not.toHaveBeenCalled(); expect(feed).not.toHaveBeenCalled();
  fireEvent.contextMenu(card()); expect(menu).toHaveBeenCalledTimes(1);
});

it("lets a player who neither controls nor owns it look, not move", async () => {
  const { layout, drop, open } = table({ can: false });
  await drag(card(), center("M3"), { x: .5, y: .82 });
  expect(layout).not.toHaveBeenCalled(); expect(drop).not.toHaveBeenCalled(); expect(screen.queryByTestId("proxy-tools")).toBeNull();
  open.mockClear(); fireEvent.click(card()); expect(open).toHaveBeenCalledTimes(1);
});

it("offers rotate, reset, return and remove, and saves the keys once after the last one", async () => {
  vi.useFakeTimers();
  const { layout, open } = table({ layout: { x: .5, y: .5 } });
  expect(Array.from(screen.getByTestId("proxy-tools").querySelectorAll("button"), button => button.getAttribute("aria-label"))).toEqual(["Rotate 90° (ATK/DEF)", "Reset position", "Take back", "Remove proxy"]);
  fireEvent.click(screen.getByTestId("proxy-position")); expect(rotate).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(card(), { key: "ArrowRight" }); fireEvent.keyDown(card(), { key: "ArrowRight", shiftKey: true }); fireEvent.keyDown(card(), { key: "+" });
  expect(layout).not.toHaveBeenCalled();
  await act(async () => { vi.advanceTimersByTime(400); });
  expect(layout).toHaveBeenCalledTimes(1); expect(layout).toHaveBeenCalledWith(1, expect.anything(), { x: .56, y: .5, scale: 1.05 });
  await act(async () => { fireEvent.click(screen.getByTestId("proxy-reset")); });
  expect(layout).toHaveBeenLastCalledWith(1, expect.anything(), null);
  fireEvent.keyDown(card(), { key: "Enter" }); expect(open).toHaveBeenCalledTimes(1);
});

it("gives a layout no log line", () => {
  expect(describeEvent({ id: "e", seq: 1, at: 1, actorSeat: 0, messages: [], action: { type: "twin.layout", actorSeat: 0, seat: 1, cardRef: "p", layout: null } } as unknown as RemoteEvent, () => "A", () => undefined)).toBeNull();
});
