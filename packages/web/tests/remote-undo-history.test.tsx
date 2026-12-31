// @vitest-environment jsdom
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { UndoSection } from "@/components/remote/ui/dock";
import { HistoryPopover, type HistoryItem } from "@/components/remote/ui/drawers";
import { TableDrawer, type TableDrawerProps } from "@/components/remote/ui/table-drawer";
import type { LogRow } from "@/components/remote/ui/log-model";
import type { UndoResult } from "@/components/remote/ui/undo-ui";

const section = (props: Partial<Parameters<typeof UndoSection>[0]>) =>
  <UndoSection label="Dark Magician → GY" enabled flash={0} histOpen={false} onUndo={() => {}} onHist={() => {}} {...props} />;

describe("Undo button", () => {
  it("keeps one label and puts the action in the tooltip and the accessible name", () => {
    const view = render(section({}));
    const button = screen.getByTestId("undo");
    expect(screen.getByTestId("undo-label").textContent).toBe("Undo");
    expect(button.textContent).toBe("UndoCtrl+Z");
    expect(button.getAttribute("aria-label")).toBe("Undo: Dark Magician → GY");
    expect(button.title).toContain("Dark Magician → GY");
    view.rerender(section({ label: "Kaiba moved to Main Phase 2" }));
    expect(button.textContent).toBe("UndoCtrl+Z");
    view.rerender(section({ enabled: false }));
    expect(button.textContent).toBe("UndoCtrl+Z");
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(button.title).toBe("Nothing to undo");
  });

  it("looks blocked with the reason, and a press still asks why", () => {
    const onUndo = vi.fn(), reason = "Undo cannot cross games";
    render(section({ reason, onUndo }));
    const button = screen.getByTestId("undo");
    expect(button.dataset.blocked).toBe("true");
    expect(button.title).toContain(reason);
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe(reason);
    fireEvent.click(button);
    expect(onUndo).toHaveBeenCalledOnce();
  });
});

describe("History popover", () => {
  function setup(first: HistoryItem[]) {
    const waiting: ((result: UndoResult) => void)[] = [], onUndo = vi.fn((_id: string) => new Promise<UndoResult>(resolve => { waiting.push(resolve); }));
    let setItems: (items: HistoryItem[]) => void = () => {};
    function Harness() { const [items, set] = useState(first); setItems = set; return <HistoryPopover open items={items} style={{}} onUndo={onUndo} />; }
    render(<Harness />);
    return { onUndo, answer: (result: UndoResult) => act(async () => { waiting.shift()!(result); }), setItems: (items: HistoryItem[]) => act(() => setItems(items)) };
  }
  const row = (index: number) => screen.getAllByTestId("history-entry")[index];

  it("shows the server's refusal on its row until the next try, then drops the undone row and stays open", async () => {
    const items = [{ id: "a", label: "Main Phase 2" }, { id: "b", label: "Dark Magician → GY" }];
    const list = setup(items);
    fireEvent.click(row(1));
    expect(row(1).getAttribute("aria-busy")).toBe("true");
    fireEvent.click(row(0));
    expect(list.onUndo).toHaveBeenCalledTimes(1);
    await list.answer({ ok: false, reason: "Cannot undo: the original physical field slot is occupied" });
    expect(within(row(1).closest("li")!).getByRole("status").textContent).toBe("Cannot undo: the original physical field slot is occupied");
    expect(within(row(0).closest("li")!).queryByRole("status")).toBeNull();

    row(1).focus(); fireEvent.click(row(1));
    expect(screen.queryByRole("status")).toBeNull();
    await list.answer({ ok: true });
    expect(row(1).textContent).toContain("Undone");
    list.setItems([items[0]]);
    expect(screen.getAllByTestId("history-entry")).toHaveLength(1);
    expect(screen.getByTestId("history-popover").hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId("history-popover"));
  });

  it("shows a known block reason at once and does not send that undo", () => {
    const list = setup([{ id: "a", label: "Tribute (2)", reason: "Undo your newer actions first" }]);
    expect(row(0).textContent).toContain("Undo your newer actions first");
    expect(row(0).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(row(0));
    expect(list.onUndo).not.toHaveBeenCalled();
  });
});

it("opens the log without undone actions, shows them on request, and keeps the drawer Undo label fixed", () => {
  const row = (id: string, rest: string, more: Partial<LogRow> = {}): LogRow => ({ id, at: 1, time: "0:01", cat: "move", kind: "CD", actorSeat: 0, actor: "Kaiba", rest, filter: "play", fresh: false, ...more });
  const log: TableDrawerProps["log"] = { color: () => "0 0 0", onCard: () => {}, onAddToDeck: () => {}, adding: false, undo: { label: "Kuriboh → GY", enabled: true, reason: "Undo cannot cross games", onUndo: () => {} },
    turns: [{ key: "t1", turn: 1, seat: 0, rows: [row("d", "read a card", { filter: "detect" }), row("c", "undid: moved", { undoes: ["b"] }), row("b", "moved", { undone: true }), row("a", "Yugi −1000 LP (8000 → 7000)", { cat: "lp", lp: { seat: 1, delta: -1000, from: 8000, to: 7000 } })] }] };
  render(<TableDrawer open tab="log" onTab={() => {}} onClose={() => {}} admin={false} log={log} settings={null} adminPanel={null} info={{ format: "", game: "", time: null, startingLp: 8000, order: [], feeds: [], extras: [] }} />);
  const texts = () => screen.getAllByTestId("log-entry").map(entry => entry.querySelector("p")!.textContent);
  expect(texts()).toEqual(["Kaiba read a card", "Kaiba: Yugi −1000 LP (8000 → 7000)"]);
  fireEvent.click(screen.getByTestId("log-show-undone"));
  expect(texts()).toEqual(["Kaiba read a card", "Kaiba undid: moved", "Kaiba movedUndone", "Kaiba: Yugi −1000 LP (8000 → 7000)"]);
  fireEvent.click(screen.getByRole("button", { name: "Detections" }));
  expect(texts()).toEqual(["Kaiba read a card"]);
  const undo = screen.getByTestId("drawer-undo");
  expect(undo.textContent).toBe("Undo Ctrl+Z");
  expect(undo.title).toContain("Undo cannot cross games");
});
