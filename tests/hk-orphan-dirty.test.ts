import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// v207 (owner 12/12/2026): room 112 was «dirty» with no open housekeeping task, so check-in stayed blocked and the
// board offered no way to clean it. The board must open a cleaning task for such a room through the existing API.
describe("housekeeping board: dirty room without a task", () => {
  const src = readFileSync("app/pms/housekeeping/board.tsx", "utf8");
  it("lists dirty rooms that have no open task", () => {
    expect(src).toMatch(/operational_status === "dirty" && r\.open_task_status == null/);
  });
  it("opens a departure cleaning task via POST /api/pms/housekeeping, only for users who may write", () => {
    expect(src).toMatch(/fetch\("\/api\/pms\/housekeeping", \{ method: "POST"/);
    expect(src).toMatch(/taskType: "departure_clean"/);
    expect(src).toMatch(/canWrite && orphanDirty\.length > 0/);
  });
});
