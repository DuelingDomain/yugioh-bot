// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

// Discord's OAuth dialog: the first authorize is cancelled (RPC error object), the second one succeeds.
const authorize = vi.hoisted(() => vi.fn());
vi.mock("@discord/embedded-app-sdk", () => ({
  Events: { ACTIVITY_LAYOUT_MODE_UPDATE: "ACTIVITY_LAYOUT_MODE_UPDATE" },
  patchUrlMappings: vi.fn(),
  DiscordSDK: class {
    instanceId = "i-1"; channelId = "c-1"; guildId = "g-1";
    ready = async () => undefined;
    subscribe = vi.fn(async () => undefined);
    unsubscribe = vi.fn(async () => undefined);
    commands = { authorize, authenticate: async () => undefined, openExternalLink: vi.fn(async () => undefined), openInviteDialog: async () => undefined };
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }), usePathname: () => "/discord" }));
vi.mock("../src/components/activity/presence", () => ({ ActivityPresence: () => null }));

import { ActivityShell, signInProblemText } from "../src/components/activity/activity-shell";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); authorize.mockReset(); });

it("shows a friendly cancel message and Try again, never the diagnostics link, then signs in on Try again", async () => {
  authorize.mockRejectedValueOnce({ code: 4002, message: "User cancelled the OAuth2 flow" }).mockResolvedValue({ code: "c" });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ access_token: "a", sessionToken: "s", expiresAt: Date.now() + 3_600_000, user: { id: 1, displayName: "P" } })));
  render(<ActivityShell clientId="1" livekitHost={null} publicOrigin="https://app.example"><p>Signed in</p></ActivityShell>);
  await act(async () => undefined);
  expect(screen.getByRole("status")).toHaveTextContent("Sign-in was cancelled. Click Try again when ready.");
  expect(screen.queryByText(/4002|OAuth2/)).toBeNull();
  expect(document.querySelector('a[href*="/discord/diagnostics"]')).toBeNull();
  const retry = screen.getByTestId("activity-retry");
  expect(retry).toHaveTextContent("Try again");
  expect(retry.className).not.toMatch(/gold/i);
  await act(async () => { fireEvent.click(retry); });
  expect(screen.getByText("Signed in")).toBeInTheDocument();
  expect(authorize).toHaveBeenCalledTimes(2);
});

it("keeps raw sign-in errors out of the player's text", () => {
  expect(signInProblemText(new Error("denied by user"))).toBe("Sign-in was cancelled. Click Try again when ready.");
  expect(signInProblemText({ code: 5000, message: "RPC_INTERNAL socket closed" })).toBe("Sign-in did not finish. Click Try again.");
  expect(signInProblemText(new TypeError("fetch failed: ECONNRESET"))).toBe("Sign-in did not finish. Click Try again.");
});
