import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// owner 15/12/2026: an approved / staff-checked check-out still showed «Εκκρεμεί εκκαθάριση» in red, and the history
// grew without end. A checked one is «✓ Ολοκληρώθηκε», and only the 5 newest show (the record itself is kept).
test("privacy history: staff-checked check-outs read as finished; 5 newest by default, the rest one click away", () => {
  const src = readFileSync("app/pms/tv/privacy-manager.tsx", "utf8");
  const settled = src.indexOf("if (staffSettled(j)) return <><span className=\"credit\">{T.settledTitle}</span>");
  assert.ok(settled > 0);
  assert.ok(settled < src.indexOf("<span className=\"debit\">⏳ {T.pendingTitle}</span>"), "checked before the pending branch");
  assert.match(src, /settledTitle: "✓ Ολοκληρώθηκε — ελέγχθηκε από το προσωπικό"/);
  assert.match(src, /<details><summary><small className="muted">\{T\.settledDetails\}<\/small><\/summary>\{details\(j\)\}<\/details>/);
  assert.match(src, /const jobs = showAllJobs \? allJobs : allJobs\.filter\(\(j, i\) => i < 5 \|\| !settled\(j\)\);/);
  assert.match(src, /const staffSettled = \(j: PrivacyJob\) => verdictOf\(j\)\.code === "STAFF_VERIFIED";/);
  assert.match(src, /const settled = \(j: PrivacyJob\) => autoReady\(j\) \|\| staffSettled\(j\);/);
  assert.ok(settled < src.indexOf('if (j.status.startsWith("BLOCKED")) return <span className="debit">'), "before the blocked branch (LOW-2)");
  assert.doesNotMatch(src, /DELETE FROM tv_privacy_jobs/); // nothing is deleted: the record stays
  // newest first from the server, so slice(0, 5) is the 5 newest
  assert.match(readFileSync("lib/tv-privacy.ts", "utf8"), /WHERE j\.owner_id=\$1 ORDER BY j\.id DESC LIMIT 60/);
});
