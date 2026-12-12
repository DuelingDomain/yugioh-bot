// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CardPopover, type CardActions, type Subject } from "../src/components/remote/ui/card-view";
import { useLayers } from "../src/components/remote/ui/use-layers";
import type { CardInfo } from "../src/components/remote/ui/catalog";

const FUWALOS: CardInfo = { id: 42141493, name: "Mulcharmy Fuwalos", type: "Effect Monster", frameType: "effect", race: "Winged Beast", attribute: "WIND", level: 4, atk: 100, def: 600,
  effectText: "If you do not control any cards (Quick Effect): You can discard this card; apply these effects this turn. You can only use this effect of \"Mulcharmy Fuwalos\" once per turn.\n● Each time your opponent Special Summons a monster(s) from the Deck and/or Extra Deck, immediately draw 1 card.\n● Once, during this End Phase, if the number of cards in your hand is more than the number of cards your opponent controls +6, you must randomly shuffle cards from your hand into the Deck so the number in your hand equals the number your opponent controls +6." };
const subject: Subject = { from: "camera", cardId: FUWALOS.id, seat: 0, ref: "c1", name: FUWALOS.name, notInDecklist: null, addErrors: [], via: "tap" };

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ cards: [] })));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function actionsWith(extra: Partial<CardActions> = {}): CardActions {
  return { canAdd: false, adding: false, onAdd: vi.fn(), canAttack: false, attackHint: "", onAttack: vi.fn(), where: "M3",
    counters: { count: 0, onChange: vi.fn() }, onReadAgain: vi.fn(), onWrong: vi.fn(), onPin: vi.fn(),
    quick: [{ id: "activate", label: "Activate effect", run: vi.fn() }, { id: "grave", label: "GY", run: vi.fn() }, { id: "banish", label: "Banish", run: vi.fn() }], ...extra };
}

/** The card popup with the table's layer rules: a press outside, a right click and Esc close it. */
function Table({ activity, actions }: { activity: boolean; actions: CardActions }) {
  const layers = useLayers(undefined, { dismissCardOnFeed: activity });
  return <div data-activity={activity ? "" : undefined}>
    <button type="button" data-testid="open" onClick={() => layers.open("card")}>Open</button>
    <div data-testid="mat" data-remote-seat="1" style={{ width: 400, height: 300 }} />
    {layers.layer === "card" ? <CardPopover activity={activity} subject={subject} info={FUWALOS} at={{ anchor: null, feed: null }} actions={actions} onClose={() => layers.close("card")} /> : null}
  </div>;
}

it("shows the DuelCam reader: full text, icon tools with tooltips and the counters under the picture", () => {
  render(<Table activity actions={actionsWith()} />);
  fireEvent.click(screen.getByTestId("open"));
  const reader = screen.getByTestId("card-popover");
  expect(reader).toHaveAttribute("data-reader");
  expect(within(reader).getByTestId("popover-name")).toHaveTextContent("Mulcharmy Fuwalos");
  expect(within(reader).getByTestId("card-reader-meta")).toHaveTextContent("Lv4 · WIND · Winged Beast / Effect · ATK 100 / DEF 600");
  expect(within(reader).getByTestId("card-reader-meta")).toHaveTextContent("M3");
  expect(within(reader).getByTestId("card-reader-text")).toHaveTextContent(/randomly shuffle cards from your hand/);
  for (const [id, label] of [["card-read-again", "Read again"], ["card-menu-wrong", "Wrong card? Search for the right one"], ["card-reader-actions", "Card actions"], ["pin-inspector", "Pin to inspector"], ["card-reader-close", "Close card (Esc)"]]) {
    const tool = within(reader).getByTestId(id);
    expect(tool).toHaveAttribute("aria-label", label);
    expect(tool.getAttribute("data-tip")).toContain(label);
    expect(tool.getAttribute("title")).toBeNull();
    expect(tool.textContent).toBe("");
  }
  expect(within(reader).getByTestId("card-read-again")).toHaveAttribute("data-tip", "Read again (Z)");
  const counters = within(reader).getByTestId("counters-row");
  expect(counters.parentElement).toContainElement(within(reader).getByTestId("big-art"));
  expect(within(counters).getByTestId("counters-count")).toHaveTextContent("0");
  expect(reader.textContent).not.toMatch(/workaround|bypass|unlock|scrape/i);
});

it("folds the board actions until Card actions is pressed", () => {
  const actions = actionsWith();
  render(<Table activity actions={actions} />);
  fireEvent.click(screen.getByTestId("open"));
  const strip = screen.getByTestId("card-reader-strip");
  expect(strip).not.toBeVisible();
  const toggle = screen.getByTestId("card-reader-actions");
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(strip).toBeVisible();
  expect(within(strip).getByTestId("quick-activate")).toHaveTextContent("Activate effect");
  expect(within(strip).getByTestId("quick-grave")).toBeInTheDocument();
  expect(within(strip).getByTestId("quick-banish")).toBeInTheDocument();
  // The header owns these: they are not repeated in the strip.
  expect(within(strip).queryByTestId("card-read-again")).toBeNull();
  expect(within(strip).queryByTestId("counters-row")).toBeNull();
  fireEvent.click(within(strip).getByTestId("quick-grave"));
  expect(actions.quick![1].run).toHaveBeenCalled();
});

it("closes the DuelCam reader on a right click anywhere, without the browser menu", () => {
  render(<Table activity actions={actionsWith()} />);
  fireEvent.click(screen.getByTestId("open"));
  expect(fireEvent.contextMenu(screen.getByTestId("card-reader-text"))).toBe(false);
  expect(screen.queryByTestId("card-popover")).toBeNull();
  fireEvent.click(screen.getByTestId("open"));
  fireEvent.pointerDown(screen.getByTestId("mat"), { button: 2 });
  expect(screen.getByTestId("card-popover")).toBeInTheDocument();
  expect(fireEvent.contextMenu(screen.getByTestId("mat"))).toBe(false);
  expect(screen.queryByTestId("card-popover")).toBeNull();
});

it("closes the DuelCam reader on a left click outside it and on Esc", () => {
  render(<Table activity actions={actionsWith()} />);
  fireEvent.click(screen.getByTestId("open"));
  fireEvent.pointerDown(screen.getByTestId("card-reader-text"));
  expect(screen.getByTestId("card-popover")).toBeInTheDocument();
  fireEvent.pointerDown(screen.getByTestId("mat"));
  expect(screen.queryByTestId("card-popover")).toBeNull();
  fireEvent.click(screen.getByTestId("open"));
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(screen.queryByTestId("card-popover")).toBeNull();
});

it("keeps the website tile popup", () => {
  render(<Table activity={false} actions={actionsWith()} />);
  fireEvent.click(screen.getByTestId("open"));
  const popup = screen.getByTestId("card-popover");
  expect(popup).not.toHaveAttribute("data-reader");
  expect(within(popup).getByTestId("quick-activate")).toBeInTheDocument();
  expect(screen.queryByTestId("card-reader-actions")).toBeNull();
  // A right click on the website does not close the popup.
  fireEvent.contextMenu(popup);
  expect(screen.getByTestId("card-popover")).toBeInTheDocument();
});

it("uses no gold in the DuelCam reader styles", () => {
  const css = readFileSync(join(__dirname, "../src/components/remote/ui/card-reader.module.css"), "utf8");
  expect(css).not.toMatch(/gold|232 185 79|#e8b94f|#f3ca75/i);
});

it("hides the Card actions button when a card has no folded actions", () => {
  render(<Table activity actions={actionsWith({ quick: [], onActivate: undefined, counters: undefined, edit: undefined, canAdd: false, canAttack: false })} />);
  fireEvent.click(screen.getByTestId("open"));
  expect(screen.getByTestId("card-read-again")).toBeInTheDocument();
  expect(screen.getByTestId("card-menu-wrong")).toBeInTheDocument();
  expect(screen.queryByTestId("card-reader-actions")).toBeNull();
  expect(screen.queryByTestId("card-reader-strip")).toBeNull();
});

it("falls back to text-only mode with no card art when NEXT_PUBLIC_CARD_IMAGES_DISABLED=1", () => {
  const prev = process.env.NEXT_PUBLIC_CARD_IMAGES_DISABLED;
  process.env.NEXT_PUBLIC_CARD_IMAGES_DISABLED = "1";
  try {
    render(<Table activity actions={actionsWith()} />);
    fireEvent.click(screen.getByTestId("open"));
    const reader = screen.getByTestId("card-popover");
    expect(reader).toHaveAttribute("data-text-only");
    expect(within(reader).queryByTestId("big-art")).toBeNull();
    expect(within(reader).getByTestId("popover-name")).toHaveTextContent("Mulcharmy Fuwalos");
    expect(within(reader).getByTestId("card-reader-text")).toHaveTextContent(/randomly shuffle cards from your hand/);
    expect(within(reader).getByTestId("counters-row")).toBeInTheDocument();
  } finally {
    if (prev === undefined) delete process.env.NEXT_PUBLIC_CARD_IMAGES_DISABLED;
    else process.env.NEXT_PUBLIC_CARD_IMAGES_DISABLED = prev;
  }
});

it("anchors and balloons up near the clicked card when an anchor rect is provided", () => {
  render(<CardPopover activity subject={subject} info={FUWALOS} at={{ anchor: { left: 220, right: 300, top: 260, bottom: 360 }, feed: null }} actions={actionsWith()} onClose={vi.fn()} />);
  const reader = screen.getByTestId("card-popover");
  expect(reader).toHaveAttribute("data-anchored");
  expect(reader.style.left).toMatch(/^\d+px$/);
  expect(reader.style.top).toMatch(/^\d+px$/);
  expect(reader.style.transformOrigin).not.toBe("");
});
