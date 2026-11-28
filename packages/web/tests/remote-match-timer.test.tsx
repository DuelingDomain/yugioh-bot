// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { RemoteMatch } from "@yugidraft/shared/remote";
import { MatchTimeSet, MatchTimer } from "@/components/remote/ui/match-timer";

afterEach(cleanup);

it("warns about ending extra turns while the panel offers Set time", async () => {
  const user = userEvent.setup();
  const match: RemoteMatch = {
    bestOf: 3, phase: "duel", games: [],
    clock: { minutes: 10, tie: "draw", startedAt: 1_000, called: { at: 601_000, turn: 5, seat: 0 } },
  };
  const onSetTime = vi.fn(async () => true);
  render(<MatchTimer match={match} turn={6} info onSetTime={onSetTime} />);
  await user.click(screen.getByTestId("match-timer"));
  const panel = within(screen.getByTestId("match-timer-info"));
  expect(panel.getByText("Setting a time ends the extra turns.")).toBeVisible();
  await user.click(panel.getByRole("button", { name: "15 min" }));
  await user.click(panel.getByRole("button", { name: "Set time" }));
  expect(onSetTime).toHaveBeenCalledWith(15);
});

it("closes the siding time editor after saving and returns focus to Set time", async () => {
  const user = userEvent.setup();
  const onSetTime = vi.fn(async () => true);
  render(<MatchTimeSet onSetTime={onSetTime} />);
  const toggle = screen.getByText("Set time", { selector: "summary" });
  await user.click(toggle);
  await user.type(screen.getByRole("spinbutton", { name: "Minutes remaining" }), "12");
  await user.click(screen.getByRole("button", { name: "Set time" }));
  expect(onSetTime).toHaveBeenCalledWith(12);
  await waitFor(() => expect(toggle.parentElement).not.toHaveAttribute("open"));
  expect(toggle).toHaveFocus();
});
