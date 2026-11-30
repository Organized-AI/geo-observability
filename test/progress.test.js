import { describe, expect, it } from "vitest";
import { passProgress } from "../public/app/js/progress.js";

describe("run progress in the portal", () => {
  it("finishes when billing or spend limits skip every answer", () => {
    expect(passProgress({ total: 4, done: 0, failed: 0, skipped: 4, running: 0 }))
      .toEqual({ total: 4, percent: 100, complete: true });
  });

  it("counts all terminal outcomes and keeps polling while jobs remain", () => {
    expect(passProgress({ total: 4, done: 1, failed: 1, skipped: 1, running: 1 }))
      .toEqual({ total: 4, percent: 75, complete: false });
    expect(passProgress({ total: 4, done: 2, failed: 1, skipped: 1, running: 0 }).complete).toBe(true);
  });

  it("does not call a pass complete before it has started", () => {
    expect(passProgress({ total: 0, running: 0 }))
      .toEqual({ total: 0, percent: 0, complete: false });
  });
});
