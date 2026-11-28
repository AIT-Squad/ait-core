import { describe, expect, it } from "vitest";
import { reportProgress, withProgress } from "../src/foundation/progress.js";

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("unit_progress", () => {
  it("isolates parallel asynchronous observers and ignores observer failures", async () => {
    const left: string[] = [], right: string[] = [];
    await Promise.all([withProgress((event) => left.push(`${event.stage}:${event.status}`), async () => { reportProgress("read", "started"); await tick(); reportProgress("read", "completed"); }),
      withProgress((event) => right.push(`${event.stage}:${event.status}`), async () => { reportProgress("persist", "started"); await tick(); reportProgress("persist", "failed"); })]);
    expect(left).toEqual(["read:started", "read:completed"]); expect(right).toEqual(["persist:started", "persist:failed"]);
    expect(withProgress(() => { throw new Error("display"); }, () => { reportProgress("read", "started"); return 42; })).toBe(42);
    expect(withProgress(async () => { throw new Error("async display"); }, () => { reportProgress("read", "started"); return 43; })).toBe(43);
    reportProgress("git", "started"); await tick(); expect(left).toHaveLength(2); expect(right).toHaveLength(2);
  });
});
