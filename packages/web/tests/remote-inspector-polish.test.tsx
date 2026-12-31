// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CardPopover, type CardActions, type Subject } from "@/components/remote/ui/card-view";
import type { CardInfo } from "@/components/remote/ui/catalog";

const info: CardInfo = { id: 89631139, name: "Blue-Eyes White Dragon", type: "Normal Monster", frameType: "normal", race: "Dragon", attribute: "LIGHT", level: 8, atk: 3000, def: 0, effectText: "A dragon." };
const subject: Subject = { from: "board", cardId: info.id, seat: 0, ref: "c1", name: info.name, notInDecklist: null, addErrors: [], via: "tap" };
const actions = { canAdd: false, adding: false, onAdd: vi.fn(), canAttack: false, attackHint: "", onAttack: vi.fn(), where: "M3", counters: { count: 2, onChange: vi.fn() }, quick: [] } as CardActions;
beforeEach(() => { vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }); vi.stubGlobal("fetch", vi.fn(async () => Response.json({ cards: [] }))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const open = (activity: boolean, extra: Partial<Subject> = {}) =>
  render(<CardPopover activity={activity} subject={{ ...subject, ...extra }} info={info} at={{ anchor: null, feed: null }} actions={actions} onClose={() => {}} />);
const css = (file: string) => readFileSync(join(__dirname, "../src/components/remote/ui", file), "utf8");

it.each([true, false])("names the counters stepper with a visible label and keeps ATK / DEF in one piece (DuelCam: %s)", activity => {
  open(activity);
  const group = screen.getByRole("group", { name: "Counters" });
  expect(within(group).getByText("Counters")).toBeInTheDocument();
  const combat = screen.getByText("ATK 3000 / DEF 0");
  const name = activity ? "combat" : "bcombat";
  expect(combat.className).toContain(name);
  expect(css(activity ? "card-reader.module.css" : "remote-ui.module.css")).toMatch(new RegExp(`^\\.${name}\\{[^}]*white-space:nowrap`, "m"));
});

it.each([true, false])("marks an uncertain name in the header (DuelCam: %s)", activity => {
  open(activity, { bestMatch: true });
  const name = screen.getByTestId("popover-name");
  expect(name).toHaveTextContent(/^Blue-Eyes White Dragon$/);
  expect(within(name).getByTestId("identity-doubt")).toHaveAttribute("title", expect.stringContaining("Best match"));
  cleanup(); open(activity);
  expect(screen.queryByTestId("identity-doubt")).toBeNull();
});
