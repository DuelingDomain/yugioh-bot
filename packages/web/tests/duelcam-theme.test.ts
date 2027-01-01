// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { chooseDuelcamTheme, duelcamThemeKey, duelcamThemeOwner, readDuelcamTheme, setDuelcamThemeOwner, shownDuelcamTheme } from "@/lib/remote/duelcam-theme";

const shown = (userId: number) => shownDuelcamTheme(readDuelcamTheme(userId), duelcamThemeOwner());

describe("DuelCam colour theme lock", () => {
  beforeEach(() => localStorage.clear());

  it("lets only the server's current owner answer choose and show a theme; storage gives no permission", () => {
    // A forged "unlocked" value or a saved theme id does nothing without the server's answer.
    localStorage.setItem(duelcamThemeKey(2), JSON.stringify({ theme: "sun", unlocked: true }));
    expect(shown(2)).toBe("default");
    localStorage.setItem(duelcamThemeKey(2), "sun");
    expect(shown(2)).toBe("default");
    chooseDuelcamTheme(2, "veil");
    expect(localStorage.getItem(duelcamThemeKey(2))).toBe("sun");

    // The owner answer opens them and the choice is saved as the id alone, per player.
    setDuelcamThemeOwner(true);
    chooseDuelcamTheme(1, "reef");
    expect(shown(1)).toBe("reef");
    expect(localStorage.getItem(duelcamThemeKey(1))).toBe("reef");

    // A refused read or a missing flag ends it at once.
    setDuelcamThemeOwner(false);
    expect(shown(1)).toBe("default");
    chooseDuelcamTheme(1, "print");
    expect(readDuelcamTheme(1)).toBe("reef");
  });
});
