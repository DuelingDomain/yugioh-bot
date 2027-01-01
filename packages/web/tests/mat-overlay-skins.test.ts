// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clampMatOverlayOpacity,
  DEFAULT_MAT_OVERLAY_OPACITY,
  DEFAULT_MAT_OVERLAY_SKIN,
  isMatOverlaySkin,
  isMatOverlaySkinAvailable,
  MAT_OVERLAY_OPACITY_KEY,
  MAT_OVERLAY_SKIN_KEY,
  MAT_OVERLAY_SKINS,
  matOverlayOwnerOf,
  normalizeMatOverlaySkin,
  resetMatOverlayPrefsForTest,
  setMatOverlayOpacity,
  setMatOverlayOwner,
  setMatOverlaySkin,
  useMatOverlayOpacity,
  useMatOverlaySkin,
} from "@/lib/remote/mat-overlay-skins";

function usePrefs() {
  return { skin: useMatOverlaySkin(), opacity: useMatOverlayOpacity() };
}

const defaults = { skin: "solid-vision", opacity: 0.85 };

/** What the browser does in this tab after another tab writes. */
function writeFromOtherTab(key: string, value: string) {
  window.localStorage.setItem(key, value);
  window.dispatchEvent(new StorageEvent("storage", { key, newValue: value }));
}

beforeEach(() => {
  window.localStorage.clear();
  resetMatOverlayPrefsForTest();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("mat overlay skins", () => {
  it("starts at the default values", () => {
    expect(DEFAULT_MAT_OVERLAY_SKIN).toBe("solid-vision");
    expect(DEFAULT_MAT_OVERLAY_OPACITY).toBe(0.85);
    expect(renderHook(usePrefs).result.current).toEqual(defaults);
  });

  it("renders the defaults on the server, even with saved values", () => {
    window.localStorage.setItem(MAT_OVERLAY_OPACITY_KEY, "0.5");
    function Probe() {
      return createElement("i", null, JSON.stringify(usePrefs()));
    }
    const html = renderToString(createElement(Probe)).replaceAll("&quot;", '"');
    expect(html).toContain(JSON.stringify(defaults));
  });

  it("reads saved values on the first client read", () => {
    window.localStorage.setItem(MAT_OVERLAY_OPACITY_KEY, "0.5");
    expect(renderHook(usePrefs).result.current).toEqual({ skin: "solid-vision", opacity: 0.5 });
  });

  it("rejects locked and unknown skins", () => {
    expect(isMatOverlaySkin("shadow-tablet")).toBe(true);
    expect(isMatOverlaySkin("neon")).toBe(false);
    expect(isMatOverlaySkin(null)).toBe(false);
    expect(isMatOverlaySkinAvailable("solid-vision")).toBe(true);
    expect(normalizeMatOverlaySkin("solid-vision")).toBe("solid-vision");

    const hook = renderHook(useMatOverlaySkin);
    for (const id of ["shadow-tablet", "millennium-filigree"] as const) {
      expect(isMatOverlaySkinAvailable(id)).toBe(false);
      expect(normalizeMatOverlaySkin(id)).toBe("solid-vision");
      act(() => setMatOverlaySkin(id));
      expect(hook.result.current).toBe("solid-vision");
      expect(window.localStorage.getItem(MAT_OVERLAY_SKIN_KEY)).toBe(JSON.stringify("solid-vision"));
    }
  });

  it("lets only the owner choose a locked skin, and drops to the default when the owner flag goes", () => {
    // The room answer names the owner: seated, developer or watching. A refused read ends it.
    for (const room of [{ devClip: true }, { isDeveloper: true }, { skinOwner: true }]) {
      expect(matOverlayOwnerOf(room, false)).toBe(true);
      expect(matOverlayOwnerOf(room, true)).toBe(false);
    }
    expect(matOverlayOwnerOf({ isDeveloper: false }, false)).toBe(false);

    const hook = renderHook(useMatOverlaySkin);
    act(() => setMatOverlayOwner(true));
    for (const { id } of MAT_OVERLAY_SKINS) {
      act(() => setMatOverlaySkin(id));
      expect(hook.result.current).toBe(id);
    }
    // Signed out, or another user of this browser: the saved locked skin does not draw.
    act(() => setMatOverlayOwner(false));
    expect(hook.result.current).toBe("solid-vision");
    // The flag can arrive after the first read: the owner's saved choice comes back.
    resetMatOverlayPrefsForTest();
    const later = renderHook(useMatOverlaySkin);
    expect(later.result.current).toBe("solid-vision");
    act(() => setMatOverlayOwner(true));
    expect(later.result.current).toBe("frost-paws");
  });

  it.each([JSON.stringify("shadow-tablet"), JSON.stringify("millennium-filigree"), JSON.stringify("neon"), "{not json", "42"])(
    "falls back to the default skin for the stored value %s",
    (raw) => {
      window.localStorage.setItem(MAT_OVERLAY_SKIN_KEY, raw);
      expect(renderHook(useMatOverlaySkin).result.current).toBe("solid-vision");
    },
  );

  it("clamps and rounds the opacity", () => {
    expect(clampMatOverlayOpacity(0.1)).toBe(0.3);
    expect(clampMatOverlayOpacity(1.5)).toBe(1);
    expect(clampMatOverlayOpacity(0.65)).toBe(0.65);
    expect(clampMatOverlayOpacity(0.6789)).toBe(0.68);
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, null, undefined, "0.5", {}]) {
      expect(clampMatOverlayOpacity(invalid)).toBe(0.85);
    }
  });

  it("persists the opacity", () => {
    const hook = renderHook(useMatOverlayOpacity);
    act(() => setMatOverlayOpacity(0.65));
    expect(hook.result.current).toBe(0.65);
    expect(window.localStorage.getItem(MAT_OVERLAY_OPACITY_KEY)).toBe("0.65");

    hook.unmount();
    resetMatOverlayPrefsForTest();
    expect(renderHook(useMatOverlayOpacity).result.current).toBe(0.65);

    act(() => setMatOverlayOpacity(0.1));
    expect(window.localStorage.getItem(MAT_OVERLAY_OPACITY_KEY)).toBe("0.3");
  });

  it("follows changes from another tab", () => {
    const hook = renderHook(usePrefs);
    act(() => writeFromOtherTab(MAT_OVERLAY_OPACITY_KEY, "0.4"));
    act(() => writeFromOtherTab(MAT_OVERLAY_SKIN_KEY, JSON.stringify("shadow-tablet")));
    expect(hook.result.current).toEqual({ skin: "solid-vision", opacity: 0.4 });

    act(() => {
      window.localStorage.clear();
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });
    expect(hook.result.current).toEqual(defaults);
  });

  it("reads storage again after every subscriber has left", () => {
    const first = renderHook(useMatOverlayOpacity);
    first.unmount();
    window.localStorage.setItem(MAT_OVERLAY_OPACITY_KEY, "0.4");
    expect(renderHook(useMatOverlayOpacity).result.current).toBe(0.4);
  });

  it("keeps the choice in this tab when storage cannot be written", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    setMatOverlayOpacity(0.5);
    expect(renderHook(useMatOverlayOpacity).result.current).toBe(0.5);
  });

  it("has no banned words in labels or notes", () => {
    for (const { label, note } of MAT_OVERLAY_SKINS) {
      expect(`${label} ${note}`).not.toMatch(/workaround|bypass|unlock/i);
    }
  });
});
