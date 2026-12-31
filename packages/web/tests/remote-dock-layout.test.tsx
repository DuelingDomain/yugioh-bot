// @vitest-environment jsdom
import React, { type ComponentProps } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BottomBar } from "../src/components/remote/ui/bottom-bar";
import { Banner } from "../src/components/remote/ui/drawers";
import { MatchResultScreen } from "../src/components/remote/ui/match-ui";
import { tapRoom } from "./tap-room-fixture";

afterEach(cleanup);

type Props = ComponentProps<typeof BottomBar>;

function dock(over: Partial<Props> = {}) {
  const props: Props = {
    players: [{ seat: 0, name: "Ann", color: "#a00", eliminated: false }, { seat: 1, name: "Bob", color: "#00a", eliminated: false }],
    turnSeat: 0, turn: 3, phase: "main1", canAct: true, nextSeat: 1, passHot: false, mine: true, turnIn: false,
    backTo: null, ask: null, onAsk: vi.fn(), onAskYes: vi.fn(), onAskNo: vi.fn(), onPass: vi.fn(), voice: null,
    undo: { label: "LP", enabled: false, flash: 0, histOpen: false, onUndo: vi.fn(), onHist: vi.fn() },
    center: <button type="button">OK</button>, onSurrender: vi.fn(), activity: { canPhase: true, onPhase: vi.fn() }, ...over,
  };
  render(<BottomBar {...props} />);
  return props;
}

describe("DuelCam dock", () => {
  it("has three regions, with only the six phase buttons in the centre", () => {
    dock();
    const left = screen.getByTestId("dock-left"), centre = screen.getByTestId("dock-phases"), right = screen.getByTestId("dock-right");
    expect(within(centre).getAllByRole("button").map(button => button.getAttribute("data-phase"))).toEqual(["draw", "standby", "main1", "battle", "main2", "end"]);
    expect(within(left).getByTestId("undo")).toBeInTheDocument();
    expect(within(left).getByTestId("history-button")).toBeInTheDocument();
    expect(within(left).getByTestId("turn-name")).toHaveTextContent("Ann's turn");
    expect(within(right).getByTestId("dock-signals")).toHaveTextContent("OK");
    expect(within(right).getByTestId("pass-turn")).toBeInTheDocument();
    const css = readFileSync(join(__dirname, "../src/components/remote/ui/remote-ui.module.css"), "utf8");
    expect(css).toContain("grid-template-columns:minmax(0,1fr) auto minmax(0,1fr)");
    expect(css).toContain("grid-template-columns:repeat(6,var(--pcol))");
  });

  it("gives Pass turn its accent and End Phase pulse only when I may pass", () => {
    dock({ passHot: true });
    const mine = screen.getByTestId("pass-turn");
    expect(mine).toBeEnabled();
    expect(mine).toHaveAttribute("data-primary");
    expect(mine).toHaveAttribute("title", "Pass turn to Bob");
    const hot = mine.className;
    cleanup();
    dock({ passHot: true, turnSeat: 1, nextSeat: 0, mine: false, canAct: false });
    const theirs = screen.getByTestId("pass-turn");
    expect(theirs).toBeDisabled();
    expect(theirs).not.toHaveAttribute("data-primary");
    expect(theirs).toHaveAttribute("title", "It is Bob's turn");
    expect(theirs.className).not.toBe(hot);
  });

  it("keeps Surrender out of the signal row, inside More", () => {
    const props = dock();
    expect(screen.queryByTestId("surrender-button")).toBeNull();
    const more = screen.getByTestId("bar-more");
    fireEvent.click(more);
    const surrender = screen.getByTestId("surrender-button");
    expect(screen.getByTestId("dock-signals")).not.toContainElement(surrender);
    fireEvent.click(surrender);
    // The table opens its confirm from here; the focus returns to More because the menu closes.
    expect(props.onSurrender).toHaveBeenCalledWith(more);
    expect(screen.queryByTestId("surrender-button")).toBeNull();
  });
});

describe("turn and phase notice", () => {
  it("takes no click and no focus", () => {
    render(<Banner banner={{ id: 1, small: "Turn 3", big: "Your turn" }} />);
    const banner = screen.getByTestId("banner");
    expect(banner).toHaveAttribute("aria-hidden", "true");
    expect(banner.querySelector("button, a, [tabindex]")).toBeNull();
    const css = readFileSync(join(__dirname, "../src/components/remote/ui/remote-ui.module.css"), "utf8");
    expect(css.match(/^\.banner\{[^}]*\}/m)?.[0]).toContain("pointer-events:none");
  });
});

describe("result screen", () => {
  it("has Quit match in its footer between the games of a match", () => {
    const room = tapRoom();
    const onQuit = vi.fn();
    const match = { ...room.state.match, bestOf: 3 as const, phase: "result" as const, games: [{ n: 1, winnerSeat: 1 }] } as ComponentProps<typeof MatchResultScreen>["match"];
    render(<MatchResultScreen room={room} match={match} mySeat={0} name={seat => `Player ${seat + 1}`} final={false} busy={false} undo={null}
      onContinue={vi.fn()} onLeave={vi.fn()} onClose={vi.fn()} onQuit={onQuit} />);
    const quit = within(screen.getByTestId("match-result")).getByTestId("match-quit");
    expect(quit.parentElement).toContainElement(screen.getByTestId("match-continue"));
    fireEvent.click(quit);
    expect(onQuit).toHaveBeenCalledWith(quit);
  });
});
