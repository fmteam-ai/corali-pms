import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// v207 (owner 12/12/2026): room 112 was «dirty» with no open housekeeping task, so check-in stayed blocked and the
// board offered no way to clean it. The board must open a cleaning task for such a room through the existing API.
test("housekeeping board: a dirty room without an open task gets a «+ Cleaning» button (housekeeping.write only)", () => {
  const src = readFileSync("app/pms/housekeeping/board.tsx", "utf8");
  assert.match(src, /operational_status === "dirty" && r\.open_task_status == null/);
  assert.match(src, /fetch\("\/api\/pms\/housekeeping", \{ method: "POST"/);
  assert.match(src, /taskType: "departure_clean"/);
  assert.match(src, /canWrite && orphanDirty\.length > 0/);
});
