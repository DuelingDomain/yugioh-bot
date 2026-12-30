// @vitest-environment jsdom
import React from "react";
import { act } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useCommandDeckMode } from "../src/lib/remote/command-deck-mode";
import { CommandDeckShell } from "../src/components/remote/ui/command-deck/CommandDeckShell";
import { PIP_STORAGE_KEY } from "../src/components/remote/ui/command-deck/pip-state";

afterEach(() => { localStorage.clear(); document.body.replaceChildren(); vi.restoreAllMocks(); });

it.each([false, true])("hydrates the same default before applying the stored Classic override (Activity=%s)", async activity => {
  localStorage.setItem("dd-duelcam-ui", "classic");
  function Mode() { return <span>{useCommandDeckMode(activity) ? "command-deck" : "classic"}</span>; }
  const host = document.createElement("div"); document.body.append(host);
  host.innerHTML = renderToString(<Mode />);
  expect(host.textContent).toBe("command-deck");
  const errors = vi.fn();
  let root!: ReturnType<typeof hydrateRoot>;
  await act(async () => { root = hydrateRoot(host, <Mode />, { onRecoverableError: errors }); });
  expect(host.textContent).toBe("classic");
  expect(errors).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

it("hydrates persisted PiP layout preferences only after the matching initial camera layout", async () => {
  localStorage.setItem(PIP_STORAGE_KEY, JSON.stringify({ layout: "split", widthPx: 420, corner: "tl" }));
  const noop = () => {};
  const props: React.ComponentProps<typeof CommandDeckShell> = {
    topHud: { chip: "Live", startedAt: null, health: { q: "good", text: "Live" }, healthOpen: false, onHealth: noop, logOpen: false, logDot: false, onLog: noop, settingsOpen: false, onSettings: noop },
    stage: { seatIds: [0, 1], mySeat: 0, turnSeat: 0, players: [], practice: false, drawerOpen: false, rotated180: false, onRotate180: noop, renderSeat: seat => <span>{seat}</span> },
    bottomBar: null,
  };
  const host = document.createElement("div"); document.body.append(host);
  host.innerHTML = renderToString(<CommandDeckShell {...props} />);
  expect(host.querySelector('[data-cd-layout="1v1-pip"]')).not.toBeNull();
  const errors = vi.fn();
  let root!: ReturnType<typeof hydrateRoot>;
  await act(async () => { root = hydrateRoot(host, <CommandDeckShell {...props} />, { onRecoverableError: errors }); });
  expect(host.querySelector('[data-cd-layout="1v1-split"]')).not.toBeNull();
  expect(errors).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});
