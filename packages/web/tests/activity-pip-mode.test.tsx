// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiscordSDK } from "@discord/embedded-app-sdk";

vi.mock("@discord/embedded-app-sdk", () => ({ Events: { ACTIVITY_LAYOUT_MODE_UPDATE: "ACTIVITY_LAYOUT_MODE_UPDATE" } }));
vi.mock("next/navigation", () => ({ usePathname: () => "/discord/remote/abc" }));

import { ActivityPipMode } from "../src/components/activity/pip-mode";
import { LAYOUT_MODE, selectPipTiles } from "../src/lib/activity/layout-mode";

describe("selectPipTiles", () => {
  // A tile is written as its data-pip-cam value; "*" marks the viewer's own seat.
  const select = (...cams: string[]) => {
    const { shown, main } = selectPipTiles(cams.map(cam => ({ cam: cam.replace("*", ""), own: cam.endsWith("*") })));
    return { shown: shown.map(tile => tile.cam), main: main?.cam ?? null };
  };

  it.each([
    ["no tile", [], [], null],
    ["lobby previews", ["lobby", "lobby"], ["lobby"], "lobby"],
    ["a lobby preview beside a seat", ["0*", "lobby"], ["lobby"], "lobby"],
    ["solo practice", ["0*"], ["0"], "0"],
    ["one camera of a spectator", ["1"], ["1"], "1"],
    ["1v1 as seat 0", ["0*", "1"], ["1"], "1"],
    ["1v1 as seat 1", ["0", "1*"], ["0"], "0"],
    ["1v1 spectator", ["1", "0"], ["0", "1"], null],
    ["1v1 where both seats are the viewer's", ["0*", "1*"], ["0", "1"], null],
    ["3 players", ["2", "0*", "1"], ["0", "1", "2"], null],
    ["4 players", ["3", "1", "2*", "0"], ["0", "1", "2", "3"], null],
  ] as const)("%s", (_name, cams, shown, main) => {
    expect(select(...cams)).toEqual({ shown, main });
  });
});

describe("ActivityPipMode", () => {
  let emit: (mode: number) => void;
  const sdk = {
    subscribe: vi.fn(async (_event: string, listener: (event: { layout_mode: number }) => void) => { emit = mode => listener({ layout_mode: mode }); }),
    unsubscribe: vi.fn(async () => undefined),
  } as unknown as DiscordSDK;
  const root = document.documentElement;

  beforeEach(() => { vi.stubGlobal("fetch", vi.fn(async () => Response.json({}))); });
  afterEach(() => { cleanup(); document.body.replaceChildren(); vi.unstubAllGlobals(); });

  /** A camera tile inside a wrapper of its own, as a seat of the table is. */
  const tile = (cam: string, own = false) => {
    const wrap = document.body.appendChild(document.createElement("section"));
    const node = wrap.appendChild(document.createElement("div"));
    node.dataset.pipCam = cam;
    if (own) node.dataset.pipOwn = "true";
    return node;
  };
  const start = () => { const view = render(<ActivityPipMode sdk={sdk} />); act(() => emit(LAYOUT_MODE.PIP)); return view; };
  const state = (node: HTMLElement) => ({
    show: node.hasAttribute("data-pip-show"), main: node.hasAttribute("data-pip-main"),
    slot: node.getAttribute("data-pip-slot"), anc: node.parentElement!.hasAttribute("data-pip-anc"),
  });
  const shown = (slot: number, main = false) => ({ show: true, main, slot: String(slot), anc: true });
  const hidden = { show: false, main: false, slot: null, anc: false };

  it("focuses the opponent in a 1v1 and follows a join, a leave and a late seat role", async () => {
    const own = tile("0", true);
    start();
    expect(root).toHaveAttribute("data-activity-pip");
    expect(state(own)).toEqual(shown(0, true));

    const opponent = tile("1");
    await waitFor(() => expect(state(opponent)).toEqual(shown(0, true)));
    expect(state(own)).toEqual(hidden);
    expect(root).toHaveAttribute("data-pip-count", "1");
    expect(own.isConnected).toBe(true);

    // The viewer has no seat after all: both cameras, side by side.
    own.removeAttribute("data-pip-own");
    await waitFor(() => expect(state(own)).toEqual(shown(0)));
    expect(state(opponent)).toEqual(shown(1));
    expect(root).toHaveAttribute("data-pip-count", "2");
    own.dataset.pipOwn = "true";
    await waitFor(() => expect(state(own)).toEqual(hidden));

    opponent.parentElement!.remove();
    await waitFor(() => expect(state(own)).toEqual(shown(0, true)));
  });

  it("shows every seat of a 3 and 4 player table in seat order", async () => {
    const tiles = [tile("2"), tile("0", true), tile("1")];
    start();
    expect(tiles.map(state)).toEqual([shown(2), shown(0), shown(1)]);
    expect(root).toHaveAttribute("data-pip-count", "3");
    const fourth = tile("3");
    await waitFor(() => expect(state(fourth)).toEqual(shown(3)));
    expect(root).toHaveAttribute("data-pip-count", "4");
  });

  it("marks an empty page, takes the first lobby preview, and removes every mark on the way out", async () => {
    const view = start();
    expect(root).toHaveAttribute("data-pip-empty");
    expect(root).toHaveAttribute("data-pip-count", "0");
    const first = tile("lobby"), second = tile("lobby");
    await waitFor(() => expect(state(first)).toEqual(shown(0, true)));
    expect(state(second)).toEqual(hidden);
    expect(root).not.toHaveAttribute("data-pip-empty");

    // A preview that stops being live loses its marks while it stays mounted.
    first.removeAttribute("data-pip-cam");
    await waitFor(() => expect(state(second)).toEqual(shown(0, true)));
    expect(state(first)).toEqual(hidden);

    act(() => emit(LAYOUT_MODE.FOCUSED));
    expect(state(second)).toEqual(hidden);
    for (const name of ["data-activity-pip", "data-pip-count", "data-pip-empty"]) expect(root).not.toHaveAttribute(name);
    expect(document.querySelector("[data-pip-anc], [data-pip-show], [data-pip-main], [data-pip-slot]")).toBeNull();
    view.unmount();
  });
});
