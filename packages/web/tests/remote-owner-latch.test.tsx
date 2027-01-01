// @vitest-environment jsdom
import React from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ read: vi.fn(), on: {} as Record<string, (payload: unknown) => void> }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock("socket.io-client", () => ({ io: () => ({ on: (name: string, handler: (payload: unknown) => void) => { server.on[name] = handler; }, connect: vi.fn(), disconnect: vi.fn(), emit: vi.fn() }) }));
vi.mock("../src/components/remote/ui/api", () => ({ remoteApi: server.read, tabId: "tab" }));
vi.mock("../src/components/remote/ui/catalog", () => ({ cardInfo: () => undefined, preloadRoomCards: () => Promise.resolve() }));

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
  server.read.mockResolvedValue({ ...table, lastSeq: 2 });
  await act(async () => { await result.current.mutate(); });
  await waitFor(() => expect(result.current.refused).toBe(false));
});
