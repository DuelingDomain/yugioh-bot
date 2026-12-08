// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../src/components/remote/ui/video-hub", () => ({ useVideoHub: () => ({ askAi: vi.fn() }) }));
vi.mock("../src/components/remote/ui/catalog", () => ({ cardArt: () => "", cardInfo: () => undefined, useCardStatus: () => ({}), searchCards: async () => [], loadCards: async () => {} }));

import { RecognitionTray, type TrayState } from "../src/components/remote/ui/recognition-tray";
import { setActivityRuntime } from "../src/lib/activity/runtime";

const base: TrayState = { seat: 0, ownerName: "Sam", status: "reading", guesses: [], note: "", reader: "none", at: { anchor: null, feed: null } };
const tray = (state: Partial<TrayState>, onClose = vi.fn()) => <RecognitionTray tray={{ ...base, ...state }} deckIds={[]} inDeck={() => null} onPick={() => {}} onClose={onClose} aiAllowed={false} saying={false} />;
const activity = () => setActivityRuntime({ publicOrigin: "https://duel.test", navigate: () => {}, openExternal: () => {} });
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }); });
afterEach(() => { cleanup(); setActivityRuntime(null); vi.useRealTimers(); vi.unstubAllGlobals(); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it("shows a small reading pill and a small No card found pill in the Activity, which closes by itself or opens Search", async () => {
  activity();
  const close = vi.fn();
  const view = render(tray({}, close));
  expect(screen.getByTestId("recognition-tray")).toHaveAttribute("data-compact-toast", "reading");
  expect(screen.getByRole("status")).toHaveTextContent("Reading card…");
  fireEvent.click(screen.getByRole("button", { name: "Cancel read" }));
  expect(close).toHaveBeenCalledTimes(1);

  close.mockClear();
  view.rerender(tray({ status: "empty" }, close));
  const pill = screen.getByTestId("recognition-tray");
  expect(pill).toHaveAttribute("data-compact-toast", "empty");
  expect(pill).toHaveTextContent("No card found");
  // The pointer on the pill holds it open; after the pointer leaves, 2.4 s start again.
  fireEvent.pointerEnter(pill);
  await wait(5000);
  expect(close).not.toHaveBeenCalled();
  fireEvent.pointerLeave(pill);
  await wait(2399);
  expect(close).not.toHaveBeenCalled();
  await wait(1);
  expect(close).toHaveBeenCalledTimes(1);

  close.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  expect(screen.getByTestId("recognition-tray")).not.toHaveAttribute("data-compact-toast");
  expect(screen.getByRole("textbox", { name: "Search any card" })).toHaveFocus();
  await wait(5000);
  expect(close).not.toHaveBeenCalled();
});

it("keeps the full tray for a choice in the Activity, and for every state on the website", async () => {
  activity();
  for (const state of [{ faceDown: true }, { manual: true }, { intent: "hand" as const }, { guesses: [{ cardId: 1, name: "Kuriboh", score: 0.4 }], status: "guesses" as const }]) {
    render(tray({ status: "empty", ...state }));
    expect(screen.getByTestId("recognition-tray")).not.toHaveAttribute("data-compact-toast");
    cleanup();
  }
  setActivityRuntime(null);
  const close = vi.fn();
  const view = render(tray({}, close));
  expect(screen.getByRole("dialog", { name: "Reading card" })).not.toHaveAttribute("data-compact-toast");
  view.rerender(tray({ status: "empty" }, close));
  expect(screen.getByTestId("recognition-tray")).toHaveTextContent("No match");
  await wait(5000);
  expect(close).not.toHaveBeenCalled();
});
