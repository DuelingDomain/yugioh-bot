// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { chooseDuelcamTheme, duelcamOwnerAnswer, readDuelcamTheme, reportDuelcamOwner, shownDuelcamTheme } from "@/lib/remote/duelcam-theme";

const shown = (userId: number) => shownDuelcamTheme(readDuelcamTheme(userId));

describe("DuelCam colour theme lock", () => {
  beforeEach(() => localStorage.clear());

  it("opens the themes for the owner only, per player, and locks them again when the server says no", () => {
    // A normal player cannot choose a locked theme.
    reportDuelcamOwner(2, duelcamOwnerAnswer({ mySeat: 1 }));
    chooseDuelcamTheme(2, "sun");
    expect(shown(2)).toBe("default");

    // The server's owner flag (devClip or isDeveloper) unlocks them for this player, not for another one in the same browser.
    reportDuelcamOwner(1, duelcamOwnerAnswer({ mySeat: 0, devClip: true }));
    chooseDuelcamTheme(1, "sun");
    expect(shown(1)).toBe("sun");
    expect(shown(2)).toBe("default");

    // A spectator answer carries no owner flag, so it changes nothing.
    reportDuelcamOwner(1, duelcamOwnerAnswer({ mySeat: -1, spectator: true, isDeveloper: false }));
    expect(shown(1)).toBe("sun");

    // A seated answer without the flag: the flag is gone, back to the default theme.
    reportDuelcamOwner(1, duelcamOwnerAnswer({ mySeat: 0, isDeveloper: false }));
    expect(shown(1)).toBe("default");
    expect(duelcamOwnerAnswer({ mySeat: -1, isDeveloper: true })).toBe(true);
  });
});
