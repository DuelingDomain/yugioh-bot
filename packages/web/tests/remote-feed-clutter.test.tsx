// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createFieldCalibration } from "@yugidraft/vision";
import { FeedCards, FeedCardsProvider } from "@/components/remote/ui/feed-cards";
import { pileHoverTip } from "@/components/remote/ui/hover-tip";
import type { TwinCard } from "@/components/remote/ui/model";
import { setMarkers } from "@/components/remote/ui/set-markers";
import type { FieldBack } from "@/lib/remote/field-track-cache";

afterEach(cleanup);
const card = (extra: Partial<TwinCard>): TwinCard => ({ ref: "c", zone: "monster", slot: 3, faceUp: true, position: "attack", ...extra }) as TwinCard;
const back = (ref: string, zone: FieldBack["zone"], x: number, y: number, w = .1, h = .15) =>
  ({ ref, zone, quad: [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }] }) as FieldBack;

it("marks a Set card only where the board has no face-up card, once for each zone and each physical card", () => {
  const refs = (backs: FieldBack[], twin: TwinCard[] = []) => setMarkers(backs, twin).map(item => item.ref);
  const m3 = back("m3", "M3", .4, .4), s1 = back("s1", "S1", .1, .7);
  expect(refs([m3, s1], [card({}), card({ ref: "s", zone: "spell", slot: 1, faceUp: false })])).toEqual(["s1"]);
  expect(refs([back("part", "M3", .4, .4, .05), m3])).toEqual(["m3"]);
  // One tilted card can have outlines in two zones.
  expect(refs([m3, back("tilted", "M4", .42, .41, .08, .12)])).toEqual(["m3"]);
  expect(refs([back("deck", "DECK", 0, 0), back("extra", "EXTRA", .9, 0)])).toEqual([]);
});

it("puts a question mark on the feed label of an uncertain card and not on a confirmed card", () => {
  const calibration = createFieldCalibration([{ x: .08, y: .08 }, { x: .92, y: .08 }, { x: .92, y: .92 }, { x: .08, y: .92 }], { playerSide: "bottom", mirrored: false });
  const info = (id?: number | null) => ({ id, name: `Card ${id}`, type: "Effect Monster", atk: Number(id) * 100, def: 0 }) as never;
  const twin = [card({ ref: "best", cardId: 1, slot: 1, bestMatch: true }), card({ ref: "fw-auto", cardId: 2, slot: 2 }), card({ ref: "fw-sure", cardId: 3, slot: 3, identityConfirmed: { seat: 0, zone: "monster", slot: 3 } }), card({ ref: "hand", cardId: 4, slot: 4 })];
  render(<FeedCardsProvider seats={[{ twin }]} info={info}><FeedCards seat={0} frame={{ position: "absolute", inset: 0 }} format="normal" read={() => calibration} /></FeedCardsProvider>);
  const marks = Object.fromEntries(screen.getAllByTestId("feed-stats").map(label => [label.textContent, within(label).queryByTestId("identity-doubt")?.title]));
  expect(marks).toEqual({ "100/0": expect.stringContaining("Best match"), "200/0": expect.stringContaining("not confirmed"), "300/0": undefined, "400/0": undefined });
});

it("shows no hover pill for an empty pile", () => {
  expect(pileHoverTip("graveyard", 0)).toBeNull();
  expect(pileHoverTip("banished", 1)).toEqual({ label: "Banished", detail: "1 card" });
});
