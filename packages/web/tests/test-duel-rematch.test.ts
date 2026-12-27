// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetTestDuelConfig,
  forgetTestDuelReturn,
  loadTestDuelConfig,
  pruneTestDuelStorage,
  rememberTestDuelConfig,
  rememberTestDuelReturn,
  testDuelRawReturnPath,
  testDuelReturnPath,
  type TestDuelLaunchConfig,
} from "../src/components/decks/test-duel";

const SAMPLE_CONFIG: TestDuelLaunchConfig = {
  mode: "domain",
  deck: { main: [46986414, 89631139, 38033121, 55144522, 83764718], extra: [23995346], side: [], deckMaster: 46986414 },
  genesys: { pointCap: 100 },
  shuffle: false,
  goFirst: true,
};

describe("test-duel rematch storage", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("remembers, loads, and forgets launch config by slug", () => {
    rememberTestDuelConfig("test-1", SAMPLE_CONFIG);
    expect(loadTestDuelConfig("test-1")).toEqual(SAMPLE_CONFIG);

    forgetTestDuelConfig("test-1");
    expect(loadTestDuelConfig("test-1")).toBeNull();
  });

  it("carries raw return path across rematch slugs", () => {
    rememberTestDuelReturn("test-1", "/decks/42");
    const raw = testDuelRawReturnPath("test-1");
    expect(raw).toBe("/decks/42");

    rememberTestDuelReturn("test-2", raw!);
    forgetTestDuelReturn("test-1");
    expect(testDuelReturnPath("test-1")).toBe("/decks");
    expect(testDuelReturnPath("test-2")).toBe("/decks/42?from=test-duel");
  });

  it("prunes expired rematch configs along with drafts and returns", () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    rememberTestDuelConfig("old-slug", SAMPLE_CONFIG);
    rememberTestDuelReturn("old-slug", "/decks/7");

    vi.spyOn(Date, "now").mockReturnValue(now + 7 * 60 * 60 * 1000);
    expect(loadTestDuelConfig("old-slug")).toBeNull();
    pruneTestDuelStorage();
    expect(window.localStorage.length).toBe(0);
  });
});
