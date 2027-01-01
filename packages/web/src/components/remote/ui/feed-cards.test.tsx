// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createFieldCalibration } from "@yugidraft/vision";
import { clearZoneGrid, publishZoneGrid } from "@/lib/remote/zone-grid";
import { cardAnchors } from "./card-anchor";
import { FeedCards, FeedCardsProvider, HubFeedCards } from "./feed-cards";
import type { TwinCard } from "./model";

afterEach(() => { cleanup(); clearZoneGrid(); vi.restoreAllMocks(); });

const frame = { width: 320, height: 180 };
const card: TwinCard = { ref: "monster", cardId: 1, zone: "monster", slot: 1, faceUp: true, position: "attack" };
const info = () => ({ id: 1, name: "Monster", type: "Effect Monster", atk: 1100, def: 1500 }) as never;
const quad = [{ x: .76, y: .72 }, { x: .62, y: .74 }, { x: .6, y: .45 }, { x: .74, y: .43 }];
const grid = createFieldCalibration([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }], { playerSide: "top", mirrored: true });
const at = (id: string) => {
  const { left, top } = screen.getByTestId(id).style;
  return [Math.round(parseFloat(left)), Math.round(parseFloat(top))];
};

it("centers on the tilted lower edge of an upside-down card, including a mirrored feed", () => {
  expect(cardAnchors(quad)?.bottom).toEqual({ x: .69, y: .73 });
  expect(cardAnchors(quad.map(p => ({ x: 1 - p.x, y: p.y })))?.bottom.x).toBeCloseTo(.31);
});

it("follows the live own outline with the grid hidden and clears it before the board catches up", () => {
  const publish = (offset?: number) => publishZoneGrid({ ownSeat: 0, format: "normal", placed: true, calibration: grid,
    tracks: offset === undefined ? [] : [{ id: card.ref, zone: "M1", quad: quad.map(p => ({ ...p, x: p.x + offset })) }] });
  publish(0);
  render(<FeedCardsProvider seats={[{ twin: [card] }]} info={info}><HubFeedCards seat={0} frame={frame} /></FeedCardsProvider>);
  expect(at("feed-stats")).toEqual([69, 73]);
  act(() => publish(-.2));
  expect(at("feed-stats")).toEqual([49, 73]);
  act(() => publish());
  expect(screen.queryByTestId("feed-stats")).toBeNull();
});

it("turns the picture before choosing the lower edge and upper status corners in Defense", () => {
  const sideways = [{ x: .2, y: .1 }, { x: .2, y: .3 }, { x: .6, y: .3 }, { x: .6, y: .1 }];
  render(<FeedCardsProvider seats={[{ twin: [{ ...card, position: "defense", counters: 2 }] }]} info={info}>
    <FeedCards seat={0} frame={frame} format="normal" read={() => grid} tracks={[{ ref: card.ref, quad: sideways }]} rotated />
  </FeedCardsProvider>);
  expect(at("feed-stats")).toEqual([60, 90]);
  expect(at("card-counters")).toEqual([74, 70]);
  expect(screen.getByTestId("card-marks").parentElement?.style.top).toBe("70%");
});

it("updates a peer from its subscribed snapshot without a calibration or a board render", () => {
  let refresh = () => {};
  let tracks = [{ ref: card.ref, quad }];
  render(<FeedCardsProvider seats={[{ twin: [] }, { twin: [card] }]} info={info}>
    <FeedCards seat={1} frame={frame} format="normal" read={() => undefined} readTracks={() => tracks} subscribe={fn => { refresh = fn; return () => {}; }} />
  </FeedCardsProvider>);
  expect(at("feed-stats")).toEqual([69, 73]);
  tracks = [];
  act(refresh);
  expect(screen.queryByTestId("feed-stats")).toBeNull();
});

it("keeps adjacent PiP labels inside the picture and uses the second card's top edge to avoid overlap", () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(frame.width);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(frame.height);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(50);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(12);
  vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) {
    return this.dataset.statsRef === card.ref ? 16 : 48;
  });
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(90);
  const twin = [card, { ...card, ref: "other", slot: 2 }];
  const tracks = twin.map(({ ref }, i) => {
    const x = i / 10;
    return { ref, quad: [{ x, y: .2 }, { x: x + .1, y: .2 }, { x: x + .1, y: .5 }, { x, y: .5 }] };
  });
  render(<FeedCardsProvider seats={[{ twin }]} info={info}>
    <FeedCards seat={0} frame={frame} format="normal" read={() => undefined} tracks={tracks} />
  </FeedCardsProvider>);
  const [first, second] = screen.getAllByTestId("feed-stats");
  expect(first.style.translate).toBe("9px 0px");
  expect(second.style.translate).toBe("0px -54px");
});

it("keeps a Defense token name and values on the lower edge of its projected polygon", () => {
  const token: TwinCard = { ...card, position: "defense", name: "Sheep", token: { atk: 0, def: 0 } };
  render(<FeedCardsProvider seats={[{ twin: [token] }]} info={info}>
    <FeedCards seat={0} frame={frame} format="normal" read={() => grid} rotated />
  </FeedCardsProvider>);
  const points = screen.getByTestId("feed-token").querySelector("polygon")!.getAttribute("points")!.split(" ").map(p => p.split(",").map(Number));
  const label = screen.getByTestId("feed-token-label");
  expect(label.textContent).toBe("Sheep0/0");
  expect(parseFloat(label.style.top)).toBeCloseTo(100 * Math.max(...points.map(p => p[1])));
});

it("anchors the activation badge and glow to the same detected outline", () => {
  const marks = [{ ref: card.ref, seat: 0, n: 1, at: Date.now() }];
  render(<FeedCardsProvider seats={[{ twin: [card] }]} info={info} marks={marks}>
    <FeedCards seat={0} frame={frame} format="normal" read={() => grid} tracks={[{ ref: card.ref, quad }]} />
  </FeedCardsProvider>);
  const mark = screen.getByTestId("feed-chain-mark");
  expect(mark.querySelector("polygon")?.getAttribute("points")).toBe(quad.map(p => `${p.x},${p.y}`).join(" "));
  expect(parseFloat(mark.querySelector("span")!.style.top)).toBeCloseTo(44);
});

it("keeps one edge near 45 degrees whatever corner the detector starts at", () => {
  const quad = [{ x: .3, y: .5 }, { x: .5, y: .302 }, { x: .8, y: .6 }, { x: .6, y: .8 }];
  const turned = [1, 2, 3, 0].map(i => quad[i]);
  expect(cardAnchors(turned)?.bottom).toEqual(cardAnchors(quad)?.bottom);
});
