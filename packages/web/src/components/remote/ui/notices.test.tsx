// @vitest-environment jsdom
import { useState } from "react";
import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { FieldWatcherUI } from "../field-watcher-ui";
import { NoticePrompt, useNoticeHistory } from "./notify-dock";
import { useZoneNotices } from "./use-zone-notices";

it("ignores both shift signals without saved zones or with the overlay off, and drops pending warnings", () => {
  const { result, rerender } = renderHook(({ on, saved, suspect }) => useZoneNotices("table", on, saved, suspect),
    { initialProps: { on: true, saved: false, suspect: true } });
  const correctRows = () => act(() => {
    result.current.noteRowFix("a");
    result.current.noteRowFix("b");
  });
  correctRows();
  expect(result.current.shiftHint).toBe(false);
  rerender({ on: false, saved: true, suspect: false });
  correctRows();
  expect(result.current.shiftHint).toBe(false);
  rerender({ on: true, saved: true, suspect: false });
  act(() => result.current.noteRowFix("a"));
  expect(result.current.shiftHint).toBe(false);
  act(() => result.current.noteRowFix("b"));
  expect(result.current.shiftHint).toBe(true);
  rerender({ on: false, saved: true, suspect: false });
  expect(result.current.shiftHint).toBe(false);
  rerender({ on: true, saved: true, suspect: false });
  expect(result.current.shiftHint).toBe(false);
});

it("clears camera and off-frame hints without replaying an old scan on re-enable", () => {
  const { result, rerender } = renderHook(on => useZoneNotices("seat", on, true, true), { initialProps: true });
  act(() => result.current.reportOffFrame("M2 out of frame"));
  expect(result.current.shiftHint).toBe(true);
  expect(result.current.offFrame).toBeTruthy();
  rerender(false);
  expect(result.current.shiftHint).toBe(false);
  expect(result.current.offFrame).toBeFalsy();
  rerender(true);
  expect(result.current.shiftHint).toBe(false);
});

function History({ choose, undo, cards = false }: { choose: () => void; undo: () => void; cards?: boolean }) {
  const summary = useNoticeHistory();
  const [open, show] = useState(false);
  return <>
    <button onClick={() => show(true)}>History {summary.count}</button>
    {!open && <NoticePrompt summary={summary} onOpen={() => show(true)} />}
    <div hidden={!open} ref={summary.setSlot} />
    {summary.slot && <FieldWatcherUI host={document.body} dock={summary.slot} enabled pending={false} statusLabel="Watching field"
      calibrated={false} calibrationDisabled={false} onCalibrate={vi.fn()} onEnabledChange={vi.fn()}
      notice={<button onClick={undo}>Undo</button>} keepUnresolved onDismiss={vi.fn()} onChoose={choose}
      prompts={cards ? ["M1", "S2"].map(zone => ({ id: zone, zone, candidates: [{ id: zone, label: "Pick " + zone }] })) : []} />}
  </>;
}

it("keeps quiet actions available from History with no automatic panel", async () => {
  const undo = vi.fn();
  render(<History undo={undo} choose={vi.fn()} />);
  const history = await screen.findByText("History 1");
  expect(screen.queryByTestId("notice-prompt")).toBeNull();
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  fireEvent.click(history);
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(undo).toHaveBeenCalledOnce();
});

it("counts only pending decisions in one line and keeps Later and card selection live", async () => {
  const choose = vi.fn();
  render(<History undo={vi.fn()} choose={choose} cards />);
  const line = await screen.findByTestId("notice-prompt");
  expect(line).toHaveTextContent("2");
  expect(line).toHaveTextContent("Main Monster Zone 1");
  expect(line).not.toHaveTextContent("Spell/Trap");
  fireEvent.click(within(line).getByText("Choose card"));
  fireEvent.click(screen.getByText("Later"));
  fireEvent.click(screen.getByText("Pick S2"));
  expect(choose).toHaveBeenCalledWith("S2", "S2");
  expect(screen.getByTestId("field-unresolved")).toHaveTextContent("Check Main Monster Zone 1");
});
