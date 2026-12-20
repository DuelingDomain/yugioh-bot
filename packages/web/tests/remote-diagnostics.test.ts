import { describe, expect, it, vi } from "vitest";
import type { RemoteRoom } from "@yugidraft/shared/remote";

vi.mock("../src/components/remote/ui/recognition-backend", () => ({
  recognitionBackendNow: () => ({
    reader: "hybrid",
    backend: "wasm",
    mode: "auto",
    ms: 42,
    note: "fallback reason",
    readerNote: "ready",
  }),
}));

import { collectRemoteDiagnostics } from "../src/components/remote/ui/remote-diagnostics";

describe("collectRemoteDiagnostics", () => {
  it("returns compact JSON-safe snapshot with last 30 events and vision state", () => {
    const events = Array.from({ length: 40 }, (_, i) => ({
      id: `e-${i}`,
      seq: i + 1,
      actorSeat: i % 2,
      userId: 100 + (i % 2),
      at: 1_700_000_000_000 + i * 1000,
      action: { type: "lp.change" },
      messages: [`Event ${i}`],
    }));

    const room = {
      slug: "test-table",
      status: "active",
      format: { id: "domain" },
      seatCount: 2,
      solo: false,
      mySeat: 0,
      events,
    } as unknown as RemoteRoom;

    const diag = collectRemoteDiagnostics({
      room,
      autoDetect: true,
      videoRate: 30,
      phoneCamera: true,
      isActivity: true,
    });

    expect(typeof diag.capturedAt).toBe("string");
    const table = diag.table as Record<string, unknown>;
    expect(table.slug).toBe("test-table");
    expect(table.status).toBe("active");
    expect(table.format).toBe("domain");
    expect(table.seatCount).toBe(2);
    expect(table.solo).toBe(false);
    expect(table.mySeat).toBe(0);

    const recentLog = table.recentLog as Array<Record<string, unknown>>;
    expect(recentLog).toHaveLength(30);
    expect(recentLog[0]).toEqual({ kind: "lp.change", seat: 0, text: "Event 10", at: 1_700_000_010_000 });
    expect(recentLog[29]).toEqual({ kind: "lp.change", seat: 1, text: "Event 39", at: 1_700_000_039_000 });

    expect(diag.vision).toEqual({
      reader: "hybrid",
      backend: "wasm",
      mode: "auto",
      ms: 42,
      note: "fallback reason",
      readerNote: "ready",
      autoDetect: true,
      videoRate: 30,
      phoneCamera: true,
    });

    expect(diag.client).toMatchObject({ isActivity: true });
    expect(() => JSON.stringify(diag)).not.toThrow();
  });

  it("handles null room gracefully", () => {
    const diag = collectRemoteDiagnostics({ room: null });
    expect(diag.table).toBeNull();
    expect((diag.client as Record<string, unknown>).isActivity).toBe(false);
  });
});
