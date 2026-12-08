import { describe, expect, it } from "vitest";
import { WorkerPool } from "../src/worker-pool.js";

describe("WorkerPool capacity and per-player live table invariants", () => {
  it("enforces maxTablesPerPlayer across queued waiters and preserves player tracking on dequeue", async () => {
    const pool = new WorkerPool(2, 1);
    const r1 = await pool.acquire([1], false, undefined, 101);
    const r2 = await pool.acquire([2], false, undefined, 102);

    // Player 3 queues for table 103 while pool is full.
    const pending3 = pool.acquire([3], true, undefined, 103);

    // Player 3 must not be able to queue a second table while already queued for table 103.
    await expect(pool.acquire([3], true, undefined, 104)).rejects.toThrow(/already have 1 live duels/);

    // Release slot 1 so player 3 is promoted to active.
    r1();
    const r3 = await pending3;

    // Player 3 is now active on table 103 and still cannot start another table.
    await expect(pool.acquire([3], false, undefined, 105)).rejects.toThrow(/already have 1 live duels/);

    r2();
    r3();
  });
});
