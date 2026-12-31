// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ZonesToggle } from "@/components/remote/ui/zones-toggle";
import { readGridPref } from "@/lib/remote/zone-grid";

afterEach(() => { cleanup(); localStorage.clear(); });

it("turns my zone marks off and on with the button and G, in the same saved choice as the duel, and not while typing", () => {
  render(<><ZonesToggle playerId={101} /><input aria-label="name" /></>);
  const toggle = screen.getByTestId("lobby-zones-toggle");
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  expect(readGridPref(true, 101)).toBe(false);
  fireEvent.keyDown(screen.getByLabelText("name"), { key: "g" });
  expect(readGridPref(true, 101)).toBe(false);
  fireEvent.keyDown(document.body, { key: "g" });
  expect(readGridPref(true, 101)).toBe(true);
});
