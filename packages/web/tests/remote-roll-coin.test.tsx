// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const NOW = 1_000_000;
vi.mock("@/components/remote/ui/api", async importOriginal => ({ ...(await importOriginal<object>()), serverNow: () => NOW }));

import { RollOverlay } from "@/components/remote/ui/coin-die";
import { ROLL_HOLD_MS, ROLL_SPIN_MS, type RollHold } from "@/components/remote/ui/roll-model";
import { HEADS_COIN_SVG, TAILS_COIN_SVG } from "@/components/remote/ui/pharaoh-coin-faces";

const UI = resolve(__dirname, "../src/components/remote/ui");
const css = readFileSync(resolve(UI, "coin-die.module.css"), "utf8");
const hold = (result: number, spent: number): RollHold => ({ eventId: `e${result}-${spent}`, seat: 1, kind: "coin", result, at: NOW - spent, until: NOW - spent + ROLL_HOLD_MS });
const show = (result: number, spent = 0) => render(<RollOverlay hold={hold(result, spent)} name={() => "Yugi"} />);

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("roll coin (Imperial Millennium Mint)", () => {
  it("tosses end over end and lands Heads at 0deg and Tails upright at 180deg, in sync with the roll time", () => {
    show(1, 300);
    const heads = screen.getByTestId("roll-coin");
    expect(heads.dataset).toMatchObject({ face: "heads", motion: "toss", axis: "x" });
    expect(heads.style.getPropertyValue("--end")).toBe("0deg");
    expect(screen.getByTestId("roll-coin-spin").style.animationDelay).toBe("-300ms");
    expect(screen.getAllByTestId("roll-coin-edge").length).toBeGreaterThanOrEqual(13);
    expect(screen.getByTestId("roll-coin-heads").querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/svg\+xml/);
    expect(screen.getByTestId("roll-coin-impact")).toBeTruthy();
    expect(screen.getByTestId("roll-overlay").dataset).toMatchObject({ kind: "coin", seat: "1", result: "1", spun: "false" });
    expect(screen.getByTestId("roll-result").textContent).toContain("Heads");
    cleanup();

    show(2, 300);
    const tails = screen.getByTestId("roll-coin");
    expect(tails.dataset.face).toBe("tails");
    expect(tails.style.getPropertyValue("--end")).toBe("180deg");
    expect(screen.getByTestId("roll-result").textContent).toContain("Tails");

    // Horizontal axis only: the toss and the Tails face turn on X, never on the old vertical Y spin.
    expect(css).toMatch(/\.coinTails\{transform:rotateX\(180deg\)/);
    expect(css).toMatch(/\.coinSpin\{[^}]*transform:rotateX\(var\(--end/);
    const lastFrame = (name: string) => css.match(new RegExp(`@keyframes ${name}\\{.*?100%\\{transform:([^}]*)\\}\\}`))?.[1];
    expect(lastFrame("coinFlipHeads")).toMatch(/rotateX\(-1800deg\)$/); // ≡ 0deg
    expect(lastFrame("coinFlipTails")).toMatch(/rotateX\(-1980deg\)$/); // ≡ 180deg
    expect(css).not.toMatch(/rotateY\(var\(--turns/);
  });

  it("shows a late screen and reduced motion at rest on the result face", () => {
    show(2, ROLL_SPIN_MS + 50);
    expect(screen.getByTestId("roll-coin").dataset.motion).toBe("rest");
    expect(screen.getByTestId("roll-overlay").dataset.spun).toBe("true");
    expect(screen.queryByTestId("roll-coin-impact")).toBeNull();
    cleanup();

    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }));
    show(1, 0);
    expect(screen.getByTestId("roll-coin").dataset).toMatchObject({ motion: "rest", face: "heads" });
    expect(screen.getByTestId("roll-coin-spin").style.animationDelay).toBe("");
  });

  it("keeps the faces original, self-contained and free of banned words", () => {
    for (const svg of [HEADS_COIN_SVG, TAILS_COIN_SVG]) {
      expect(svg).toMatch(/^<svg [^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
      expect(svg).not.toMatch(/<image|href="http/);
    }
    expect(HEADS_COIN_SVG).toContain("HEADS");
    expect(TAILS_COIN_SVG).toContain("TAILS");
    const sources = ["coin-die.tsx", "coin-die.module.css", "pharaoh-coin-faces.tsx"].map(file => readFileSync(resolve(UI, file), "utf8")).join("\n");
    expect(sources).not.toMatch(/workaround|bypass|unlock/i);
  });

  it("keeps impact ring, flash and sparks hidden until landing (delay + forwards fill survive)", () => {
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({ sel: sel.trim(), body }));
    const shared = rules.find(r => r.sel === ".coinRing,.coinFlash,.coinSpark");
    expect(shared?.body).toContain("animation-delay:calc(var(--land) + var(--spent,0ms))");
    expect(shared?.body).toContain("animation-fill-mode:forwards");
    for (const name of ["coinRing", "coinFlash", "coinSpark"]) {
      const own = rules.filter(r => r.sel === `.${name}` || r.sel.startsWith(`.${name}[`));
      expect(own.length).toBeGreaterThan(0);
      for (const r of own) {
        expect(r.body).not.toMatch(/(^|;)\s*animation\s*:/);
        expect(r.body).not.toMatch(/animation-fill-mode:\s*both/);
      }
      expect(rules.find(r => r.sel === `.${name}`)?.body).toContain(`animation-name:${name}`);
    }
  });
});
