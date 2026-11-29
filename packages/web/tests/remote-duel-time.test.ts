import { describe, expect, it } from "vitest";
import { formatDuelTime } from "@/components/remote/ui/chrome";
import { MATCH_TIME_RULE, MATCH_TIME_RULE_TOURNAMENT, matchClockDisplay, sidingHasSeatDeadlines, sidingTotalMs, type Match } from "@/components/remote/ui/match-model";

describe("duel clock", () => {
  it("shows mm:ss, then h:mm:ss from one hour", () => {
    expect(formatDuelTime(0)).toBe("00:00");
    expect(formatDuelTime(65_900)).toBe("01:05");
    expect(formatDuelTime(59 * 60_000 + 59_000)).toBe("59:59");
    expect(formatDuelTime(3_600_000)).toBe("1:00:00");
    expect(formatDuelTime(3_600_000 * 2 + 61_000)).toBe("2:01:01");
    expect(formatDuelTime(-5000)).toBe("00:00");
  });
});

it("displays the recorded match clock, warning thresholds and extra turns", () => {
  const match: Match = { bestOf: 3, phase: "duel", games: [], clock: { minutes: 60, tie: "draw", startedAt: 5_000 } };
  const deadline = 3_605_000;
  expect(matchClockDisplay(match, 1, 5_000)?.text).toBe("60:00");
  // A casual best of three times each game; a tournament table and a one-game table show the one match timer.
  expect(matchClockDisplay(match, 1, 5_000)).toMatchObject({ label: "Game time left 60:00", rule: MATCH_TIME_RULE });
  expect(matchClockDisplay(match, 1, 5_000, true)).toMatchObject({ label: "Match time left 60:00", rule: MATCH_TIME_RULE_TOURNAMENT });
  expect(matchClockDisplay({ ...match, bestOf: 1 }, 1, 5_000)?.label).toBe("Match time left 60:00");
  expect(matchClockDisplay(match, 1, deadline - 300_000)?.tone).toBeUndefined();
  expect(matchClockDisplay(match, 1, deadline - 299_999)?.tone).toBe("amber");
  expect(matchClockDisplay(match, 1, deadline - 59_999)?.tone).toBe("red");
  match.clock!.called = { at: deadline, turn: 8, seat: 1 };
  expect(matchClockDisplay(match, 8, deadline)?.text).toBe("Time · Turn 0");
  expect(matchClockDisplay(match, 11, deadline + 90_000)?.text).toBe("Extra 3/3");
  match.clock!.offAt = deadline + 100_000;
  expect(matchClockDisplay(match, 11, deadline + 100_000)?.text).toBe("No timer");
});

it("shows the full time while a stopped match clock waits for the next game, and one siding clock for every seat", () => {
  const match: Match = { bestOf: 3, phase: "siding", games: [], clock: { minutes: 45, tie: "draw" } };
  expect(matchClockDisplay(match, 1, 9_999_999)?.text).toBe("45:00");
  const shared = { deadline: 300_000, seatDeadlines: { 0: 300_000, 1: 300_000 }, ready: [], extendedFor: [0] };
  expect(sidingHasSeatDeadlines(shared)).toBe(false);
  expect([0, 1].map(seat => sidingTotalMs(shared, seat))).toEqual([300_000, 300_000]);
  // Siding written before the shared clock keeps its own ends per seat.
  const old = { deadline: 300_000, seatDeadlines: { 0: 300_000, 1: 180_000 }, ready: [], extendedFor: [0] };
  expect(sidingHasSeatDeadlines(old)).toBe(true);
  expect([0, 1].map(seat => sidingTotalMs(old, seat))).toEqual([300_000, 180_000]);
});
