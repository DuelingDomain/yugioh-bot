// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ZonesToggle } from "@/components/remote/ui/zones-toggle";
import { readGridPref } from "@/lib/remote/zone-grid";

afterEach(() => { cleanup(); localStorage.clear(); });

it("keeps my zone overlay off until I turn it on, by button or G but not while typing, and remembers that choice", () => {
  // The old default saved "on" without a click: it does not count.
  localStorage.setItem("dd-zone-grid:v1:101:own", "1");
  localStorage.setItem("dd-zone-grid:own", "1");
  const ui = render(<><ZonesToggle playerId={101} /><input aria-label="name" /></>);
  const pressed = () => screen.getByTestId("lobby-zones-toggle").getAttribute("aria-pressed");
  expect(pressed()).toBe("false");
  expect(readGridPref(false, 101)).toBe(false);
  fireEvent.click(screen.getByTestId("lobby-zones-toggle"));
  expect(pressed()).toBe("true");
  ui.unmount();
  render(<><ZonesToggle playerId={101} /><input aria-label="name" /></>);
  expect(pressed()).toBe("true");
  fireEvent.keyDown(screen.getByLabelText("name"), { key: "g" });
  expect(pressed()).toBe("true");
  fireEvent.keyDown(document.body, { key: "g" });
  expect(pressed()).toBe("false");
});
