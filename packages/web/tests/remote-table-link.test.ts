// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { decodeRemoteVideoFrame, decodeRemoteVideoJson } from "@yugidraft/shared/ws/remote-video-protocol";
import { TableLink } from "@/lib/remote/table-link";

afterEach(() => { vi.unstubAllGlobals(); });

it("sends the camera-on announcement again when the first send failed", async () => {
  let failures = 1;
  const sent: unknown[] = [], sockets: FakeSocket[] = [];
  class FakeSocket {
    readyState = 1; binaryType = "arraybuffer"; bufferedAmount = 0;
    onopen?: () => void; onmessage?: (event: { data: unknown }) => void; onerror?: () => void; onclose?: () => void;
    constructor() { sockets.push(this); }
    send(data: string | Uint8Array) {
      if (typeof data === "string") return;
      if (failures-- > 0) throw new Error("The socket did not take the message");
      sent.push(decodeRemoteVideoJson<{ payload: unknown }>(decodeRemoteVideoFrame(data)!.payload)!.payload);
    }
    close() {}
  }
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ token: "t" })));
  const link = new TableLink({ slug: "s", onData: () => {}, onPeers: () => {}, floorTier: () => 0, WebSocketImpl: FakeSocket as never });
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  sockets[0]!.onopen?.();
  sockets[0]!.onmessage?.({ data: JSON.stringify({ type: "auth", ok: true }) });
  const track = { readyState: "live" } as MediaStreamTrack;
  vi.useFakeTimers();
  link.setCamera(track);
  expect(sent).toEqual([]);
  // No other event comes: the link tries again by itself, and says it once.
  await vi.advanceTimersByTimeAsync(500);
  expect(sent).toEqual([{ type: "camera", on: true }]);
  link.setCamera(track);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sent).toHaveLength(1);
  // Every try of "off" fails. The camera comes back, so that announcement is not needed, and the next one has a full budget.
  failures = 4;
  link.setCamera(undefined);
  await vi.advanceTimersByTimeAsync(60_000);
  link.setCamera(track);
  failures = 1;
  link.setCamera(undefined);
  await vi.advanceTimersByTimeAsync(500);
  expect(sent).toEqual([{ type: "camera", on: true }, { type: "camera", on: false }]);
  link.dispose();
  vi.useRealTimers();
});
