// v207 certification gate 4: the OFF-DEVICE selector-pack generator for the Xiaomi 113 (android-tv/test/xiaomi113/
// make-selector-pack.mjs). Synthetic evidence folders (the shape xiaomi113-account-readonly.ps1 writes) — no TV, no adb.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePack, derivePack, parseStrings, denied, deniedLauncher, DENY, DENY_LAUNCHER } from "../android-tv/test/xiaomi113/make-selector-pack.mjs";

const FP = "Xiaomi/river/river:14/UKN1.240806.017/V816.0.26.6.4.7.URTMIXM:user/release-keys";
const S = "com.android.tv.settings", L = "com.google.android.apps.tv.launcherx";
const node = (pkg: string, id: string, text: string, clickable = false) => `<node resource-id="${id ? pkg + ":id/" + id : ""}" class="android.widget.TextView" package="${pkg}" text="${text}" content-desc="" clickable="${clickable}" />`;
const xml = (...n: string[]) => `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${n.join("")}</hierarchy>`;
const STRINGS = `Package name=com.android.tv.settings id=7f
  type string id=13 entryCount=6
    resource 0x7f130001 string/accounts_category_title
      () "Accounts &amp; Sign In"
      (el) "Λογαριασμοί και σύνδεση"
    resource 0x7f130002 string/account_remove
      () "Remove account"
      (el) "Κατάργηση λογαριασμού"
    resource 0x7f130003 string/factory_reset_title
      () "Factory reset"
      (el) "Επαναφορά εργοστασιακών ρυθμίσεων"
    resource 0x7f130004 string/go_offline
      () "Remove and go offline"
      (el) "Κατάργηση και εκτός σύνδεσης"
    resource 0x7f130005 string/remove_short
      () "Remove"
      (el) "Κατάργηση"
    resource 0x7f130006 string/switch_account
      () "Switch account"
      (el) "Εναλλαγή λογαριασμού"
`;

function evidence(o: { fp?: string; locale?: string; twoPanel?: boolean; launcher?: boolean; detailExtra?: string[]; removeRows?: number; confirm?: string; active?: boolean; noActiveDump?: boolean; activity?: string } = {}) {
  const d = mkdtempSync(join(tmpdir(), "x113-"));
  writeFileSync(join(d, "A1-A3-device-locale.txt"), `ro.build.fingerprint=${o.fp ?? FP}\nro.build.version.sdk=34\npersist.sys.locale=${o.locale ?? "el-GR"}\n`);
  writeFileSync(join(d, "A4-settings-package.txt"), `package:${(o.twoPanel ?? true) ? "/system_ext/priv-app/TvSettingsTwoPanel/TvSettingsTwoPanel.apk" : "/system/priv-app/TvSettings/TvSettings.apk"}=${S}\n`);
  writeFileSync(join(d, "A7-launcher.txt"), (o.launcher ?? true) ? `package:${L}\n` : "package:com.mitv.tvhome\n");
  writeFileSync(join(d, "ui-01-settings-home.xml"), xml(node(S, "title", "Λογαριασμοί και σύνδεση", true), node(S, "title", "Οθόνη και ήχος", true)));
  writeFileSync(join(d, "ui-02-accounts-list.xml"), xml(node(S, "title", "name#0a1b2c3d"), node(S, "summary", "acct#11223344")));
  const rm = Array.from({ length: o.removeRows ?? 1 }, () => node(S, "title", "Κατάργηση", true));
  writeFileSync(join(d, "ui-03-account-detail.xml"), xml(node(S, "decor_title", "name#0a1b2c3d"), node(S, "decor_subtitle", "acct#11223344"), node(S, "title", "Συγχρονισμός"), ...(o.active ? [] : [node(S, "title", "Εναλλαγή λογαριασμού", true)]), ...rm, ...(o.detailExtra ?? [])));
  // the ACTIVE account's own pane: identity shown, no «switch account» row (the guard's premise)
  if (!o.noActiveDump) writeFileSync(join(d, "ui-05-active-account-detail.xml"), xml(node(S, "decor_title", "name#99aa88bb"), node(S, "decor_subtitle", "acct#99aa88bb"), node(S, "title", "Προτιμήσεις περιεχομένου")));
  if (o.confirm) {
    writeFileSync(join(d, "ui-06-confirm-dialog.xml"), o.confirm);
    writeFileSync(join(d, "ui-06-confirm-dialog-summary.txt"), `screen=06-confirm-dialog\ntopResumedActivity=ActivityRecord{c5ab261 u0 ${L}/${o.activity ?? ".accounts.sliceprovider.removal.AccountRemovalActivity"} t301}\n`);
  }
  return d;
}
const state = (r: ReturnType<typeof makePack>, id: string) => r.checks.find((c: { id: string }) => c.id === id)?.state;

test("X1. complete Greek Google TV evidence + the live (second-account) dialog → a pack PROPOSAL for this exact build and language", () => {
  const r = makePack(evidence({ confirm: xml(node(L, "", "acct#55667788"), node(L, "", "Να καταργηθεί ο λογαριασμός;"), node(L, "action_remove", "Κατάργηση", true), node(L, "action_cancel", "Ακύρωση", true)) }), { strings: STRINGS });
  assert.equal(r.verdict, "READY_FOR_CODE_REVIEW", JSON.stringify(r.checks, null, 1));
  assert.deepEqual([r.pack.lTitle, r.pack.lActivity], [["Να καταργηθεί ο λογαριασμός;"], ".accounts.sliceprovider.removal.AccountRemovalActivity"]);
  assert.equal(r.pack.fingerprintPrefix, FP, "the exact firmware build, not a family prefix");
  assert.deepEqual([r.pack.sdk, r.pack.language, r.pack.googleTv, r.pack.gRemove, r.pack.lOk, r.pack.gSwitch], [34, "el", true, ["Κατάργηση"], ["Κατάργηση"], ["Εναλλαγή λογαριασμού"]]);
  assert.match(r.java, /new String\[\]\{"Εναλλαγή λογαριασμού"\}, new String\[\]\{"Να καταργηθεί ο λογαριασμός;"\}, "\.accounts\.sliceprovider\.removal\.AccountRemovalActivity"\),$/, "the 14-argument pack: guard + positive dialog pins");
  // the guard's premise is not proven without the active account's pane → REVIEW
  const noAct = makePack(evidence({ noActiveDump: true, confirm: xml(node(L, "", "acct#55667788"), node(L, "", "Να καταργηθεί ο λογαριασμός;"), node(L, "", "Κατάργηση", true)) }), { strings: STRINGS });
  assert.deepEqual([noAct.verdict, state(noAct, "P7")], ["INCOMPLETE", "REVIEW"]);
  // a dialog without its title node → P8 FAIL (no positive pin)
  const noTitle = makePack(evidence({ confirm: xml(node(L, "", "acct#55667788"), node(L, "", "Κατάργηση", true)) }), { strings: STRINGS });
  assert.equal(state(noTitle, "P8"), "FAIL");
  // ui-03 taken on the ACTIVE account (no switch row) → the guard cannot be pinned → REVIEW, no pack line
  const act = makePack(evidence({ active: true, confirm: xml(node(L, "", "acct#55667788"), node(L, "", "Να καταργηθεί ο λογαριασμός;"), node(L, "action_remove", "Κατάργηση", true)) }), { strings: STRINGS });
  assert.deepEqual([act.verdict, state(act, "P7"), act.java], ["INCOMPLETE", "REVIEW", ""]);
  assert.match(r.java, /^new Pack\("xiaomi-river-34-[^"]+-el", true, "Xiaomi\/river\//);
  assert.match(r.note, /PROPOSAL ONLY/);
});

test("X2. without the live dialog (the recommended default on the 113): launcher words are only candidates → INCOMPLETE, never a guessed button", () => {
  const ls = `    resource 0x7f010001 string/remove_account_confirm\n      () "Remove"\n      (el) "Κατάργηση"\n`;
  const r = makePack(evidence(), { strings: STRINGS, launcherStrings: ls });
  assert.equal(r.verdict, "INCOMPLETE");
  assert.equal(state(r, "P8"), "REVIEW");
  assert.deepEqual(r.pack.lOk, []);
  assert.equal(makePack(evidence(), { strings: STRINGS }).verdict, "INCOMPLETE", "no launcher words at all");
  assert.equal(makePack(evidence(), {}).verdict, "INCOMPLETE", "no strings: P4/P9 missing");
  assert.equal(r.java, "", "no Java line to copy unless READY_FOR_CODE_REVIEW");
});

test("X3. refusals: not a Xiaomi build, inconsistent Settings/launcher, two remove rows, whole-device wording, the last-account dialog", () => {
  assert.deepEqual([makePack(evidence({ fp: "google/sdk_google_atv_amati_x86/x:14/a/b:user/dev-keys" })).verdict, makePack(evidence({ fp: "google/x" })).reason], ["NO_PACK", "NOT_XIAOMI_FIRMWARE"]);
  assert.equal(state(makePack(evidence({ launcher: false }), { strings: STRINGS }), "P3"), "FAIL");
  assert.equal(state(makePack(evidence({ removeRows: 2 }), { strings: STRINGS }), "P7"), "FAIL", "the remove row is not unique");
  assert.equal(state(makePack(evidence({ detailExtra: [node(S, "title", "Επαναφορά εργοστασιακών ρυθμίσεων", true)] }), { strings: STRINGS }), "P7"), "FAIL");
  const last = makePack(evidence({ confirm: xml(node(L, "", "acct#11223344"), node(L, "", "Κατάργηση και επαναφορά συσκευής", true), node(L, "", "Κατάργηση και εκτός σύνδεσης", true)) }), { strings: STRINGS });
  assert.deepEqual([last.verdict, state(last, "P8")], ["NO_PACK", "FAIL"]);
  assert.equal(makePack(evidence({ locale: "de-DE" }), { strings: STRINGS }).verdict, "NO_PACK", "a language with no observed words");
});

test("X4. the firmware's own whole-device phrases (Greek) are all caught by the deny list — the same stems the TV component refuses", () => {
  const r = makePack(evidence(), { strings: STRINGS });
  assert.equal(state(r, "P9"), "PASS", JSON.stringify(r.checks));
  const extra = STRINGS + `    resource 0x7f130009 string/wipe_x\n      () "Wipe the device"\n      (el) "Καθάρισμα συσκευής"\n`;
  assert.equal(state(makePack(evidence(), { strings: extra }), "P9"), "FAIL", "an uncaught phrase is named, not ignored");
  const java = readFileSync("android-tv/accountcleanup/src/gr/hotelcorali/tv/accountcleanup/Selectors.java", "utf8");
  for (const stem of ["επαναφορ", "εργοστασ", "εκτός σύνδεσης", "χωρίς σύνδεση", "βασική λειτουργία", "βασική τηλεόραση", "μορφοποίηση"]) assert.ok(java.includes(`"${stem}"`), stem);
  // the generator judges with EXACTLY the shipped lists (no wider list of its own)
  assert.ok(DENY.length > 8 && DENY.every((w) => java.includes(`"${w}"`)) && DENY_LAUNCHER.every((w) => DENY.includes(w)));
  assert.equal(denied("Κατάργηση λογαριασμού"), false);
  // review: the launcher is judged with the launcher list the TV uses (deniedLauncher) — a launcher phrase only the
  // Settings list catches is NOT caught on the TV → named as uncovered, no pack
  const ls = `    resource 0x7f010002 string/delete_all\n      () "Delete all accounts"\n      (el) "Διαγραφή όλων των λογαριασμών"\n`;
  assert.equal(denied("Διαγραφή όλων των λογαριασμών"), true);
  assert.equal(deniedLauncher("Διαγραφή όλων των λογαριασμών"), false);
  assert.equal(state(makePack(evidence(), { strings: STRINGS, launcherStrings: ls }), "P9"), "FAIL");
  assert.equal(Object.keys(parseStrings(STRINGS)).length, 6);
});

test("X5. off-device only: the tool runs no adb / process and never edits the shipped packs", () => {
  const src = readFileSync("android-tv/test/xiaomi113/make-selector-pack.mjs", "utf8");
  assert.doesNotMatch(src, /child_process|execSync|spawn|\badb\s/);
  assert.doesNotMatch(src, /writeFileSync\([^)]*Selectors/);
  const before = createHash("sha256").update(readFileSync("android-tv/accountcleanup/src/gr/hotelcorali/tv/accountcleanup/Selectors.java")).digest("hex");
  makePack(evidence(), { strings: STRINGS });
  assert.equal(createHash("sha256").update(readFileSync("android-tv/accountcleanup/src/gr/hotelcorali/tv/accountcleanup/Selectors.java")).digest("hex"), before);
  const sel = readFileSync("android-tv/accountcleanup/src/gr/hotelcorali/tv/accountcleanup/Selectors.java", "utf8");
  // the shipped Xiaomi pack is EXACTLY the reviewed generator proposal (v6), nothing hand-edited
  const prop = readFileSync("docs/qa/xiaomi113/selector-pack-proposal-20261204-v6.txt", "utf8").split("\n").find((l) => l.includes("new Pack("))!.trim();
  assert.ok(sel.includes(prop), "Selectors.java carries the v6 proposal line verbatim");
  // 2026-12-12: every real-device pack (Xiaomi 113 el/en, HORIZON 112 el/en) is a stored generator proposal, verbatim.
  // 16/12/2026: the HORIZON «en» pack for UKRE.260524.089 is hand-written from on-screen dumps — its proposal must say so
  // (review LOW: X5 proves «a reviewed, named basis», not generator output, for that one)
  const provenance = (f: string) => { const h = readFileSync(f, "utf8"); return h.startsWith("VERDICT: READY_FOR_CODE_REVIEW") || /^DERIVED \([a-z]+\): DERIVED_FROM_FIRMWARE_STRINGS/m.test(h) ? "GENERATOR" : /^Basis: OBSERVED ON SCREEN/m.test(h) ? "OBSERVED_ON_SCREEN" : "NONE"; };
  assert.equal(provenance("docs/qa/horizon112/selector-pack-proposal-20261216-en.txt"), "OBSERVED_ON_SCREEN");
  const props = ["docs/qa/xiaomi113/selector-pack-proposal-20261204-v6.txt", "docs/qa/xiaomi113/selector-pack-proposal-20261212-en.txt", "docs/qa/horizon112/selector-pack-proposal-20261212-el.txt", "docs/qa/horizon112/selector-pack-proposal-20261212-en.txt", "docs/qa/horizon112/selector-pack-proposal-20261216-en.txt"]
    .map((f) => { assert.notEqual(provenance(f), "NONE", `${f}: no stated basis`); return readFileSync(f, "utf8").split("\n").find((l) => l.includes("new Pack("))!.trim(); });
  const shipped = sel.split("\n").map((l) => l.trim()).filter((l) => /^new Pack\("(xiaomi|horizon)/.test(l));
  assert.deepEqual(shipped.sort(), props.sort(), "exactly the reviewed proposals (16/12: HORIZON new build «en», from on-screen dumps), nothing extra");
});

test("X6. the 113's real account page: the remove row reads «Κατάργηση προφίλ» (a launcherx string) next to a preview that says «θα διαγραφούν… δεδομένα» — accepted only as an exact firmware string", () => {
  const ls = `    resource 0x7f140181 string/obf_7f140181\n      () "Remove profile"\n      (el) "Κατάργηση προφίλ"\n    resource 0x7f140182 string/obf_7f140182\n      () "Remove work profile"\n      (el) "Κατάργηση προφίλ εργασίας"\n`;
  const preview = [node(S, "info_title", "Να καταργηθεί ο λογαριασμός;"), node(S, "info_summary", "Με την κατάργηση αυτού του λογαριασμού θα διαγραφούν όλα τα σχετικά δεδομένα από τη συσκευή σας.")];
  const d = evidence({ removeRows: 0, detailExtra: [node(S, "title", "Κατάργηση προφίλ", true), ...preview] });
  const r = makePack(d, { strings: STRINGS, launcherStrings: ls });
  assert.equal(state(r, "P7"), "PASS", JSON.stringify(r.checks));
  assert.deepEqual(r.pack.gRemove, ["Κατάργηση προφίλ"]);
  assert.equal(denied("Με την κατάργηση αυτού του λογαριασμού θα διαγραφούν όλα τα σχετικά δεδομένα"), false, "the preview is not whole-device wording for the TV");
  // a work-profile row is never taken as the account's remove row
  const w = makePack(evidence({ removeRows: 0, detailExtra: [node(S, "title", "Κατάργηση προφίλ εργασίας", true)] }), { strings: STRINGS, launcherStrings: ls });
  assert.equal(state(w, "P7"), "FAIL");
  // a remove word that is not a string of this firmware → FAIL (no guessed label)
  const ls2 = ls.replace(/Κατάργηση προφίλ"/, 'Κάτι άλλο"');
  assert.equal(state(makePack(d, { strings: STRINGS, launcherStrings: ls2 }), "P7"), "FAIL");
});

test("X7. two-panel Settings home: the focused entry's label repeated as the right pane's header (decor_title) is not a second entry; two real rows still FAIL", () => {
  const d = evidence();
  writeFileSync(join(d, "ui-01-settings-home.xml"), xml(node(S, "decor_title", "Ρυθμίσεις"), node(S, "title", "Λογαριασμοί και σύνδεση", true), node(S, "decor_title", "Λογαριασμοί και σύνδεση")));
  assert.equal(state(makePack(d, { strings: STRINGS }), "P5"), "PASS");
  writeFileSync(join(d, "ui-01-settings-home.xml"), xml(node(S, "title", "Λογαριασμοί και σύνδεση", true), node(S, "title", "Λογαριασμοί και σύνδεση", true)));
  assert.equal(state(makePack(d, { strings: STRINGS }), "P5"), "FAIL");
  const java = readFileSync("android-tv/accountcleanup/src/gr/hotelcorali/tv/accountcleanup/AccountUiCleanup.java", "utf8");
  assert.match(java, /if \(!idIs\(n, "decor_title"\)\) hit\.add\(n\)/, "the TV skips the same header");
});

test("X8. the 113's live second-account dialog (pilot 2026-12-03): obfuscated ids, buttons «Κατάργηση» / «Ακύρωση» → lOk = [«Κατάργηση»]; the Java presses by exact text and the account shown", () => {
  const O = "obf";
  const dlg = xml(node(L, O, "name#a4fef43a"), node(L, O, "acct#55667788"), node(L, O, "Να καταργηθεί ο λογαριασμός;"),
    node(L, O, "Αυτή η ενέργεια θα καταργήσει τον λογαριασμό σας και δεν θα είστε πλέον συνδεδεμένοι στις υπηρεσίες Google σε αυτήν τη συσκευή."),
    node(L, O, "Κατάργηση", true), node(L, O, "Ακύρωση", true));
  const r = makePack(evidence({ confirm: dlg }), { strings: STRINGS });
  assert.equal(state(r, "P8"), "PASS", JSON.stringify(r.checks));
  assert.deepEqual(r.pack.lOk, ["Κατάργηση"]);
  assert.equal(deniedLauncher("Αυτή η ενέργεια θα καταργήσει τον λογαριασμό σας και δεν θα είστε πλέον συνδεδεμένοι στις υπηρεσίες Google σε αυτήν τη συσκευή."), false);
  const java = readFileSync("android-tv/accountcleanup/src/gr/hotelcorali/tv/accountcleanup/AccountUiCleanup.java", "utf8");
  assert.match(java, /for \(String g : pack\.lOk\) if \(t\.equals\(g\)\)/, "exact text, not «contains» (the title «Να καταργηθεί…» is never the button)");
  assert.match(java, /ABORT L_CONFIRM_IDENTITY_NOT_SHOWN/, "the ACTIVE account's remove row returns to Home (no dialog) → abort, nothing pressed");
});

// 2026-12-12: the HORIZON 112 (Expressluck, Google TV). Its dialog closed too fast for a dump: observed on video + system log.
const HFP = "HORIZON/HORIZON_4K_RATV3/cottongreen:14/UKRC.260302.020/15128738:user/release-keys";
const LS = ["0x7f140181|Remove profile|Κατάργηση προφίλ", "0x7f1406ed|Switch account|Εναλλαγή λογαριασμού", "0x7f140194|Remove account?|Να καταργηθεί ο λογαριασμός;", "0x7f14065d|Remove|Κατάργηση", "0x7f140200|Cancel|Ακύρωση"]
  .map((l) => { const [id, en, el] = l.split("|"); return `    resource ${id} string/obf_${id.slice(2)}\n      () "${en}"\n      (el) "${el}"\n`; }).join("");
function horizon(observed: Record<string, string> | null) {
  const d = evidence({ fp: HFP, removeRows: 0, detailExtra: [node(S, "title", "Κατάργηση προφίλ", true)] });
  if (observed) writeFileSync(join(d, "ui-06-confirm-observed.txt"), Object.entries(observed).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  return d;
}
const OBS = { title: "Να καταργηθεί ο λογαριασμός;", button: "Κατάργηση", activity: ".accounts.sliceprovider.removal.AccountRemovalActivity", source: "video + logcat" };

test("X9. HORIZON 112: a known family (id «horizon-…»); the dialog observed on video + log is accepted only with the firmware's own words", () => {
  const r = makePack(horizon(OBS), { strings: STRINGS, launcherStrings: LS });
  assert.equal(r.verdict, "READY_FOR_CODE_REVIEW", JSON.stringify(r.checks, null, 1));
  assert.match(r.pack.id, /^horizon-/);
  assert.deepEqual([r.pack.lOk, r.pack.lTitle, r.pack.lActivity], [["Κατάργηση"], ["Να καταργηθεί ο λογαριασμός;"], OBS.activity]);
  for (const bad of [{ button: "Κατάργηση και επαναφορά" }, { button: "OK" }, { title: "Κάτι άλλο;" }, { activity: "AccountRemovalActivity" }, { source: "" }])
    assert.equal(state(makePack(horizon({ ...OBS, ...bad }), { strings: STRINGS, launcherStrings: LS }), "P8"), "FAIL", JSON.stringify(bad));
  assert.equal(makePack(evidence({ fp: "Samsung/x" })).reason, "NOT_XIAOMI_FIRMWARE", "other families still refused");
});

test("X10. --derive-lang en: the same pack in English from the firmware's string tables; refused when a word is missing or ambiguous", () => {
  const r = makePack(horizon(OBS), { strings: STRINGS, launcherStrings: LS });
  const d = derivePack(r, { strings: STRINGS, launcherStrings: LS, toLang: "en" });
  assert.equal(d.verdict, "DERIVED_FROM_FIRMWARE_STRINGS", d.reason);
  assert.deepEqual([d.pack.id.endsWith("-en"), d.pack.gRemove, d.pack.lOk, d.pack.gSwitch, d.pack.lTitle], [true, ["Remove profile"], ["Remove"], ["Switch account"], ["Remove account?"]]);
  assert.equal(derivePack(r, { strings: STRINGS, launcherStrings: LS.replace('() "Switch account"', '(de) "Konto wechseln"'), toLang: "en" }).verdict, "NO_PACK", "a word with no English value");
  assert.equal(derivePack(r, { strings: STRINGS, launcherStrings: LS + `    resource 0x7f140999 string/obf\n      () "Delete"\n      (el) "Κατάργηση"\n`, toLang: "en" }).verdict, "NO_PACK", "«Κατάργηση» maps to two English words → ambiguous");
  assert.equal(derivePack({ verdict: "INCOMPLETE" }, { strings: STRINGS, launcherStrings: LS, toLang: "en" }).verdict, "NO_PACK", "only from a READY pack");
  assert.equal(denied("Delete and format as device storage") && !denied("Payment information"), true, "English whole-device «and format» caught, «information» not");
});
