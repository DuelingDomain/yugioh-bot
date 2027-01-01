// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ read: vi.fn(), on: {} as Record<string, (payload: unknown) => void> }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock("socket.io-client", () => ({ io: () => ({ on: (name: string, handler: (payload: unknown) => void) => { server.on[name] = handler; }, connect: vi.fn(), disconnect: vi.fn(), emit: vi.fn() }) }));
vi.mock("../src/components/remote/ui/api", () => ({ remoteApi: server.read, tabId: "tab" }));
vi.mock("../src/components/remote/ui/catalog", () => ({ cardInfo: () => undefined, useCardInfo: () => () => undefined, preloadRoomCards: () => Promise.resolve() }));

import { useRemoteRoom } from "../src/components/remote/ui/use-remote-room";

afterEach(cleanup);
const table = { slug: "t1", lastSeq: 1, status: "lobby", seats: [], state: {}, events: [], mySeat: 0, isDeveloper: true };

it("keeps the owner extras off after a refused read, also after a socket snapshot, until a read succeeds", async () => {
  server.read.mockResolvedValue(table);
  const { result } = renderHook(() => useRemoteRoom("t1"), { wrapper: ({ children }) => <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false, dedupingInterval: 0 }}>{children}</SWRConfig> });
  await waitFor(() => expect(result.current.room).toBeDefined());
  expect(result.current.refused).toBe(false);
  server.read.mockRejectedValue(Object.assign(new Error("Sign in"), { status: 401 }));
  await act(async () => { await result.current.mutate().catch(() => undefined); });
  await waitFor(() => expect(result.current.refused).toBe(true));
  await act(async () => { server.on["remote:private"]({ table: { ...table, lastSeq: 2 }, state: {}, events: [] }); });
  expect(result.current.room?.lastSeq).toBe(2);
  expect(result.current.refused).toBe(true);
  server.read.mockResolvedValue({ ...table, isDeveloper: false });
  await act(async () => { await result.current.mutate(); });
  await waitFor(() => expect(result.current.refused).toBe(false));
  expect(result.current.room?.lastSeq).toBe(2);
  expect(result.current.viewer?.isDeveloper).toBe(false);
});

it("honors a refusal while a newer read is pending and stays locked through a server error", async () => {
  server.read.mockResolvedValue(table);
  const { result } = renderHook(() => useRemoteRoom("t1"), { wrapper: ({ children }) =>
    <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>{children}</SWRConfig> });
  await waitFor(() => expect(result.current.viewer?.isDeveloper).toBe(true));
  let refuse!: (error: Error) => void, fail!: (error: Error) => void;
  server.read.mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }))
    .mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  const first = result.current.mutate(), second = result.current.mutate();
  await act(async () => { refuse(Object.assign(new Error("Sign in"), { status: 401 })); await first; });
  expect(result.current.refused).toBe(true);
  await act(async () => { fail(Object.assign(new Error("Unavailable"), { status: 503 })); await second; });
  expect(result.current.viewer).toBeUndefined();
  expect(result.current.refused).toBe(true);
  await act(async () => { await result.current.mutate(); });
  expect(result.current.viewer?.isDeveloper).toBe(true);
});

it("waits for a fresh answer on remount after a refusal despite a cached owner board", async () => {
  const cache = new Map();
  const mount = () => renderHook(() => useRemoteRoom("t1"), { wrapper: ({ children }) =>
    <SWRConfig value={{ provider: () => cache, shouldRetryOnError: false }}>{children}</SWRConfig> });
  server.read.mockResolvedValue(table);
  const first = mount();
  await waitFor(() => expect(first.result.current.viewer?.isDeveloper).toBe(true));
  server.read.mockRejectedValue(Object.assign(new Error("Sign in"), { status: 401 }));
  await act(async () => { await first.result.current.mutate(); });
  expect(first.result.current.refused).toBe(true);
  first.unmount();
  let finish!: (room: typeof table) => void;
  server.read.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const next = mount();
  expect(next.result.current.room?.lastSeq).toBe(1);
  expect(next.result.current.viewer).toBeUndefined();
  await act(async () => finish(table));
  await waitFor(() => expect(next.result.current.viewer?.isDeveloper).toBe(true));
});

it("restores the Activity theme from the authenticated replay response and releases it on exit", async () => {
  const { DuelcamThemeScope } = await import("../src/components/remote/ui/duelcam-theme");
  const { RemoteReplayScreen } = await import("../src/components/remote/ui/replay");
  const { duelcamThemeKey, DUELCAM_THEME_ATTR } = await import("../src/lib/remote/duelcam-theme");
  localStorage.setItem(duelcamThemeKey(7), "reef");
  server.read.mockResolvedValue({ table, initial: { match: {}, seats: [] }, steps: [], skinOwner: true });
  const replay = render(<DuelcamThemeScope userId={7}><RemoteReplayScreen slug="t1" /></DuelcamThemeScope>);
  await waitFor(() => expect(document.documentElement).toHaveAttribute(DUELCAM_THEME_ATTR, "reef"));
  replay.unmount();
  expect(document.documentElement).not.toHaveAttribute(DUELCAM_THEME_ATTR);
  localStorage.removeItem(duelcamThemeKey(7));
});
