// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { DuelcamThemeScope } from "@/components/remote/ui/duelcam-theme";
import { DuelcamThemesButton } from "@/components/remote/ui/duelcam-themes-button";
import { DUELCAM_THEMES, setDuelcamThemeOwner } from "@/lib/remote/duelcam-theme";
import { MAT_OVERLAY_SKINS, resetMatOverlayPrefsForTest, setMatOverlayOwner } from "@/lib/remote/mat-overlay-skins";

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  setDuelcamThemeOwner(false);
  resetMatOverlayPrefsForTest();
  localStorage.clear();
});

it("shows the locks, follows owner access changes and keeps the viewer's choices", () => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value() { this.open = true; } });
  render(<DuelcamThemeScope userId={101}><DuelcamThemesButton className="toolbar" /></DuelcamThemeScope>);
  const button = screen.getByRole("button", { name: "Themes" });
  fireEvent.click(button);
  expect(button).toHaveAttribute("aria-expanded", "true");
  const colour = screen.getByTestId("duelcam-theme-reef");
  const skin = screen.getByTestId("mat-overlay-skin-frost-paws");
  expect(colour).toBeDisabled();
  expect(skin).toBeDisabled();
  act(() => { setDuelcamThemeOwner(true); setMatOverlayOwner(true); });
  for (const theme of DUELCAM_THEMES) expect(screen.getByTestId("duelcam-theme-" + theme.id)).toBeEnabled();
  for (const item of MAT_OVERLAY_SKINS) expect(screen.getByTestId("mat-overlay-skin-" + item.id)).toBeEnabled();
  fireEvent.click(colour);
  fireEvent.click(skin);
  expect(document.documentElement).toHaveAttribute("data-duelcam-theme", "reef");
  expect(skin).toHaveAttribute("aria-pressed", "true");
  fireEvent(screen.getByRole("dialog"), new Event("close"));
  expect(button).toHaveFocus();
  fireEvent.click(button);
  expect(screen.getByTestId("duelcam-theme-reef")).toHaveAttribute("aria-checked", "true");
  act(() => { setDuelcamThemeOwner(false); setMatOverlayOwner(false); });
  expect(document.documentElement).not.toHaveAttribute("data-duelcam-theme");
  expect(screen.getByTestId("mat-overlay-skin-frost-paws")).toBeDisabled();
});
