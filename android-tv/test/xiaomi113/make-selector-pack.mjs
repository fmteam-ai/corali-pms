#!/usr/bin/env node
// v207 certification gate 4 — OFF-DEVICE ONLY. Turns the evidence folder of the separately approved READ-ONLY procedure
// (android-tv/test/xiaomi113-account-readonly.ps1, docs/V207-XIAOMI-113-COMPAT-PLAN.md) into a PROPOSED selector pack
// for ONE firmware in ONE language. It never talks to a TV, never runs adb, never edits Selectors.java: it writes a
// proposal (JSON + text with the Java line) into the output folder, for code review + JVM tests + a separately approved
// pilot with disposable accounts. Anything missing or ambiguous → verdict INCOMPLETE / NO_PACK, never a guess.
//
//   node android-tv/test/xiaomi113/make-selector-pack.mjs <evidence dir> <out dir> [--strings settings-strings.txt]
//        [--launcher-strings launcher-strings.txt]
// The strings files are «aapt2 dump resources <apk>» of the APKs pulled with -WithApkPull (read on this PC).
import { readFileSync, existsSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// the same resource NAMES as the shipped packs (Selectors.java ACC / RM / CT); OK is android:ok (system resource)
export const ROLES = { accounts: ["accounts_category_title"], remove: ["account_header_remove_account", "account_remove"], confirmTitle: ["account_remove"] };
// whole-device wording: EXACTLY the shipped component's lists (Selectors.DENY / DENY_LAUNCHER), read from its source —
// the generator never judges a phrase «caught» that the TV would press past (certification review)
const SELECTORS = readFileSync(new URL("../../accountcleanup/src/gr/hotelcorali/tv/accountcleanup/Selectors.java", import.meta.url), "utf8");
function javaList(name) {
  const m = new RegExp(`static final String\\[\\] ${name} = \\{([\\s\\S]*?)\\};`).exec(SELECTORS);
  if (!m) throw new Error(`Selectors.${name} not found`);
  return [...m[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]);
}
export const DENY = javaList("DENY");
export const DENY_LAUNCHER = javaList("DENY_LAUNCHER");
export const DENY_EN = DENY.filter((w) => /^[ -~]+$/.test(w));
// «Remove profile» / «Κατάργηση προφίλ»: the Xiaomi 113 (Google TV, Settings two-panel) shows the account's remove row
// with this launcherx-provided label (read-only evidence 2026-12-03); exact match only («…προφίλ εργασίας» is NOT it)
const REMOVE_WORD = /^(remove|remove account|remove profile|κατάργηση|κατάργηση λογαριασμού|κατάργηση προφίλ|αφαίρεση|αφαίρεση λογαριασμού|διαγραφή λογαριασμού)$/i;
// the «Switch account» row of a NON-active account's pane (Google TV): the pack's active-account guard (gSwitch)
const SWITCH_WORD = /^(switch account|εναλλαγή λογαριασμού)$/i;
// the launcher dialog's title, pinned positively (exactly one node on the TV)
const TITLE_WORD = /^(remove account\?|να καταργηθεί ο λογαριασμός;)$/i;
const LAUNCHER = "com.google.android.apps.tv.launcherx";
// fingerprint prefix → pack id prefix. 2026-12-12: the HORIZON 112 (Expressluck, Google TV) joined with its own read-only evidence.
export const FAMILIES = [["Xiaomi/", "xiaomi"], ["HORIZON/", "horizon"]];
const SETTINGS = "com.android.tv.settings";

// the account's own removal preview, exact sentence only (Selectors.ACCOUNT_DATA_PREVIEWS — HORIZON 112 en pilot)
export const ACCOUNT_DATA_PREVIEWS = javaList("ACCOUNT_DATA_PREVIEWS");
const noPreview = (s) => ACCOUNT_DATA_PREVIEWS.reduce((t, p) => t.split(p).join(" "), String(s ?? ""));
/** Mirror of Selectors.containsWord: a Latin deny word must start a word («wipe» is not in «Swipe»). */
export function containsWord(l, d) {
  const latin = /^[a-z]/i.test(d);
  for (let i = l.indexOf(d); i >= 0; i = l.indexOf(d, i + 1)) if (!latin || i === 0 || !/\p{L}/u.test(l[i - 1])) return true;
  return false;
}
export function denied(s) { const l = noPreview(s).toLowerCase(); return DENY.some((d) => containsWord(l, d)); }
/** The launcher dialog is judged as the TV judges it (AccountUiCleanup: deniedLauncher → DENY_LAUNCHER only). */
export function deniedLauncher(s) { const l = noPreview(s).toLowerCase(); return DENY_LAUNCHER.some((d) => containsWord(l, d)); }

export function kv(text) {
  const o = {};
  for (const line of text.split(/\r?\n/)) { const i = line.indexOf("="); if (i > 0) o[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  return o;
}

/** «aapt2 dump resources» → { name: { "": default, el: …, en: … } } for string resources only. */
export function parseStrings(text) {
  const out = {}; let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const r = /^\s*resource 0x[0-9a-f]+ string\/([A-Za-z0-9_.]+)/.exec(line);
    if (r) { cur = out[r[1]] = {}; continue; }
    if (/^\s*resource /.test(line) || /^\s*type /.test(line)) { cur = null; continue; }
    const v = cur && /^\s*\(([a-zA-Z-]*)\)\s+"(.*)"\s*$/.exec(line);
    if (v) cur[v[1].split("-")[0]] = v[2].replace(/\\"/g, '"').replace(/\\'/g, "'");
  }
  return out;
}

/** UI dump (redacted XML of the procedure) → flat node list. */
export function parseUi(xml) {
  const nodes = [];
  for (const m of xml.matchAll(/<node\b([^>]*?)\/?>/g)) {
    const a = {};
    for (const p of m[1].matchAll(/([a-z-]+)="([^"]*)"/g)) a[p[1]] = p[2].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'");
    nodes.push({ id: a["resource-id"] ?? "", text: a.text ?? "", desc: a["content-desc"] ?? "", pkg: a.package ?? "", clickable: a.clickable === "true" });
  }
  return nodes;
}
const idIs = (n, id) => n.id.endsWith(":id/" + id);
const valueOf = (s, lang) => (s ? s[lang] ?? (lang === "en" ? s[""] : undefined) : undefined);

export function makePack(evDir, { strings = null, launcherStrings = null } = {}) {
  const checks = []; const add = (id, state, detail) => checks.push({ id, state, detail });
  const read = (f) => (existsSync(join(evDir, f)) ? readFileSync(join(evDir, f), "utf8") : null);
  const dev = kv(read("A1-A3-device-locale.txt") ?? "");
  const fp = dev["ro.build.fingerprint"] ?? "";
  const sdk = Number(dev["ro.build.version.sdk"]);
  const loc = (dev["persist.sys.locale"] || dev["settings system system_locales"] || dev["ro.product.locale"] || "").split(",")[0];
  const lang = /^[a-z]{2}/.test(loc) ? loc.slice(0, 2) : "";
  // the firmware families a read-only procedure exists for (xiaomi113-/horizon112-account-readonly.ps1); anything else: no pack
  const family = FAMILIES.find(([prefix]) => fp.startsWith(prefix));
  if (!family) return { verdict: "NO_PACK", reason: "NOT_XIAOMI_FIRMWARE", checks: [{ id: "P1", state: "FAIL", detail: `fingerprint «${fp || "missing"}» is not a known family (${FAMILIES.map(([p]) => p).join(", ")})` }] };
  add("P1", "PASS", `fingerprint ${fp} (the pack matches this exact build only)`);
  add("P2", Number.isInteger(sdk) && sdk > 0 && ["el", "en"].includes(lang) ? "PASS" : "FAIL", `sdk ${dev["ro.build.version.sdk"] ?? "?"} · UI language «${loc || "?"}»`);
  const sp = read("A4-settings-package.txt") ?? ""; const la = (read("A7-launcher.txt") ?? "") + (read("A5-settings-launcher-packages.txt") ?? "");
  const twoPanel = /TwoPanel/i.test(sp); const launcherx = la.includes(LAUNCHER);
  if (!sp.includes(SETTINGS)) add("P3", "FAIL", "the Settings package com.android.tv.settings was not found (A4)");
  else add("P3", twoPanel === launcherx ? "PASS" : "FAIL", `Settings ${twoPanel ? "two-panel (Google TV)" : "TvSettings (Android TV)"} · launcherx ${launcherx ? "installed" : "absent"}${twoPanel === launcherx ? "" : " — inconsistent: no pack"}`);
  const googleTv = twoPanel && launcherx;

  // P4 the Settings resource names exist and have words in the TV's language (the app reads them from the firmware)
  const S = strings ? parseStrings(strings) : null;
  const labels = {};
  if (!S) add("P4", "MISSING", "Settings strings (aapt2 dump resources of the pulled Settings APK) not given");
  else {
    const miss = [];
    for (const [role, names] of Object.entries(ROLES)) {
      labels[role] = names.map((n) => valueOf(S[n], lang)).filter(Boolean);
      if (!labels[role].length) miss.push(`${role} (${names.join("/")})`);
    }
    add("P4", miss.length ? "FAIL" : "PASS", miss.length ? `no «${lang}» words for: ${miss.join(", ")}` : Object.entries(labels).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" · "));
  }

  const ui = (name) => { const x = read(`ui-${name}.xml`); return x ? parseUi(x) : null; };
  const home = ui("01-settings-home"), list = ui("02-accounts-list"), detail = [ui("03-account-detail"), ui("04-account-detail-scrolled")].filter(Boolean).flat(), confirm = ui("06-confirm-dialog");
  // P5 the accounts entry is unique on the Settings home screen
  if (!home) add("P5", "MISSING", "ui-01-settings-home.xml");
  else if (!labels.accounts) add("P5", "MISSING", "needs P4");
  // the right pane's header (decor_title) repeats the focused entry's label: not a target (AccountUiCleanup.findUnique skips it)
  else { const n = home.filter((x) => x.pkg === SETTINGS && !idIs(x, "decor_title") && labels.accounts.includes(x.text)).length; add("P5", n === 1 ? "PASS" : "FAIL", `accounts entry «${labels.accounts.join("/")}» shown ${n}× on the Settings home (pane headers not counted)`); }
  // P6 the account row: e-mail (redacted acct#…) as summary, under Settings ids
  if (!list) add("P6", "MISSING", "ui-02-accounts-list.xml");
  else {
    const rows = list.filter((x) => idIs(x, "summary") && /acct#[0-9a-f]{8}/.test(x.text));
    const foreign = [...new Set(list.map((x) => x.pkg).filter((p) => p && p !== SETTINGS))];
    add("P6", rows.length >= 1 && !foreign.length ? "PASS" : "FAIL", `${rows.length} account row(s) with the e-mail as «summary»${foreign.length ? ` · other packages on screen: ${foreign.join(", ")}` : ""}`);
  }
  // P7 the account's page: identity ids + exactly ONE remove row, no whole-device wording
  let gRemove = [], gSwitch = [];
  if (!detail.length) add("P7", "MISSING", "ui-03-account-detail.xml");
  else {
    const ids = ["decor_title", "decor_subtitle"].filter((id) => detail.some((x) => idIs(x, id)));
    const bad = detail.filter((x) => denied(x.text.replace(/acct#[0-9a-f]{8}|name#[0-9a-f]{8}/g, "")) || denied(x.desc));
    // the rows of 03 and 04 (scrolled) overlap: count per screen, each must show at most one, together exactly one text
    const rows = (n) => (n ?? []).filter((x) => idIs(x, "title") && (REMOVE_WORD.test(x.text.trim()) || (labels.remove ?? []).includes(x.text)));
    const per = [ui("03-account-detail"), ui("04-account-detail-scrolled")].filter(Boolean).map((n) => rows(n).length);
    const rm = [...new Set(rows(detail).map((x) => x.text))];
    gRemove = googleTv ? rm : [];
    // provenance: the observed row word must be a firmware string (Settings or launcher) in the TV's language
    const fw = [S, launcherStrings ? parseStrings(launcherStrings) : null].filter(Boolean).flatMap((src) => Object.values(src).map((s) => valueOf(s, lang)));
    const unknown = fw.length ? rm.filter((w) => !fw.includes(w)) : [];
    const ok = ids.length === 2 && rm.length === 1 && per.every((k) => k <= 1) && !bad.length && !unknown.length;
    // Google TV: the active-account guard needs the «Switch account» row of a NON-active account (a firmware string)
    gSwitch = googleTv ? [...new Set(detail.filter((x) => idIs(x, "title") && SWITCH_WORD.test(x.text.trim()) && (!fw.length || fw.includes(x.text))).map((x) => x.text))] : [];
    // the guard's premise: the ACTIVE account's own pane (ui-05) shows its identity and NOT the switch row
    const active = ui("05-active-account-detail");
    const premise = !googleTv || (active && ["decor_title", "decor_subtitle"].every((id) => active.some((x) => idIs(x, id))) && !active.some((x) => idIs(x, "title") && SWITCH_WORD.test(x.text.trim())));
    const sw = !googleTv ? "" : gSwitch.length !== 1 ? ` · NO single «switch account» row: take ui-03 on a NON-active account`
      : !premise ? ` · switch row ${JSON.stringify(gSwitch)} but NO ui-05-active-account-detail.xml proving the active account's pane lacks it` : ` · switch row ${JSON.stringify(gSwitch)} (active-account guard; absent on the active account's pane)`;
    if (!premise) gSwitch = [];
    add("P7", !ok ? "FAIL" : googleTv && gSwitch.length !== 1 ? "REVIEW" : "PASS", `identity ids [${ids.join(", ")}] · remove row(s) ${JSON.stringify(rm)} per screen ${JSON.stringify(per)}${sw}${unknown.length ? ` · NOT A FIRMWARE STRING: ${JSON.stringify(unknown)}` : ""}${bad.length ? ` · WHOLE-DEVICE WORDING: ${bad.map((x) => x.text).join(" | ")}` : ""}`);
  }
  // P8 the confirmation: Google TV's launcher button (lOk) — from the live dialog (B2, default NOT done on the 113) or
  // from the launcher's strings (candidates only: a person must pick, the tool never guesses a destructive button)
  let lOk = [], lTitle = [], lActivity = "";
  if (!googleTv) add("P8", "PASS", "Android TV kind: TvSettings' own confirmation (android:ok + the title from P4)");
  else if (confirm) {
    const btn = confirm.filter((x) => x.pkg === LAUNCHER && x.clickable && REMOVE_WORD.test(x.text.trim()));
    const bad = confirm.filter((x) => deniedLauncher(x.text.replace(/acct#[0-9a-f]{8}/g, "")));
    if (bad.length) add("P8", "FAIL", `the dialog shows whole-device wording (${bad.map((x) => x.text).join(" | ")}): the last-account dialog — never a pack source`);
    else {
      lOk = [...new Set(btn.map((x) => x.text))];
      const titles = confirm.filter((x) => x.pkg === LAUNCHER && TITLE_WORD.test(x.text.trim()));
      lTitle = titles.length === 1 ? [titles[0].text] : [];
      const sum = read("ui-06-confirm-dialog-summary.txt") ?? "";
      const m = /topResumedActivity=ActivityRecord\{\S+ u0 com\.google\.android\.apps\.tv\.launcherx\/(\.[A-Za-z0-9_.$]+) /.exec(sum);
      lActivity = m ? m[1] : "";
      const okP8 = lOk.length === 1 && lTitle.length === 1 && !!lActivity;
      add("P8", okP8 ? "PASS" : "FAIL", `launcher confirmation button(s) ${JSON.stringify(lOk)} · title ${JSON.stringify(titles.map((x) => x.text))} · activity «${lActivity || "missing (ui-06-confirm-dialog-summary.txt)"}»`);
    }
  } else if (read("ui-06-confirm-observed.txt") !== null && launcherStrings) {
    // 2026-12-12 (HORIZON 112): the dialog closes too fast for a UI dump; it was observed on video (title + button) and
    // its activity in the system log («Displayed …»). Accepted ONLY when the title and the button are the launcher's own
    // strings in the TV's language, the button is the remove word, nothing whole-device, and the source is named.
    const ob = kv(read("ui-06-confirm-observed.txt"));
    const Lw = Object.values(parseStrings(launcherStrings)).map((x) => valueOf(x, lang)).filter(Boolean);
    const t = (ob.title ?? "").trim(), b = (ob.button ?? "").trim(), act = (ob.activity ?? "").trim(), src = (ob.source ?? "").trim();
    const why = [];
    if (!TITLE_WORD.test(t) || !Lw.includes(t)) why.push(`title «${t}» is not the launcher's remove-account title in «${lang}»`);
    if (!REMOVE_WORD.test(b) || !Lw.includes(b) || deniedLauncher(b)) why.push(`button «${b}» is not a plain launcher remove word in «${lang}»`);
    if (!/^\.[A-Za-z0-9_.$]+$/.test(act)) why.push(`activity «${act}» missing / malformed`);
    if (!src) why.push("source (how it was observed) missing");
    if (!why.length) { lOk = [b]; lTitle = [t]; lActivity = act; }
    add("P8", why.length ? "FAIL" : "PASS", why.length ? why.join(" · ") : `observed (${src}): button ${JSON.stringify(lOk)} · title ${JSON.stringify(lTitle)} · activity «${lActivity}» — all launcher strings of this firmware`);
  } else if (launcherStrings) {
    const L = parseStrings(launcherStrings);
    const cand = [...new Set(Object.values(L).map((s) => valueOf(s, lang)).filter((v) => v && REMOVE_WORD.test(v.trim())))];
    add("P8", "REVIEW", `no live dialog (B2 not done, as recommended): launcher words that could be the button: ${JSON.stringify(cand)} — a person confirms ONE in the pilot with disposable accounts`);
  } else add("P8", "MISSING", "launcher confirmation words: neither ui-06-confirm-dialog.xml nor the launcher strings");

  // P9 the firmware's own whole-device words in the TV's language → the language deny list (pack-specific)
  const denyWords = [], uncovered = [];
  for (const [src, judge] of [[S, denied], [launcherStrings ? parseStrings(launcherStrings) : null, deniedLauncher]]) {
    if (!src) continue;
    for (const s of Object.values(src)) { const en = s[""] ?? s.en; const v = valueOf(s, lang); if (en && v && DENY_EN.some((d) => new RegExp(`\\b${d}`, "i").test(en)) && v.length <= 60) { denyWords.push(v.toLowerCase()); if (!judge(v) && !uncovered.includes(v.toLowerCase())) uncovered.push(v.toLowerCase()); } }
  }
  add("P9", !S ? "MISSING" : uncovered.length ? "FAIL" : "PASS", !S ? "needs the strings" : uncovered.length ? `whole-device words NOT caught by the deny list: ${JSON.stringify(uncovered)}` : `${new Set(denyWords).size} whole-device phrases of the firmware are all caught by the deny list`);

  const id = `${family[1]}-${(fp.split("/")[1] || "x").replace(/[^a-z0-9]/gi, "")}-${sdk}-${(fp.split("/")[4] || "").split(":")[0].replace(/[^A-Za-z0-9.]/g, "").slice(-12).replace(/^\.+/, "")}-${lang}`;
  const failed = checks.filter((c) => c.state === "FAIL"); const open = checks.filter((c) => c.state === "MISSING" || c.state === "REVIEW");
  const verdict = failed.length ? "NO_PACK" : open.length ? "INCOMPLETE" : "READY_FOR_CODE_REVIEW";
  const q = (a) => `new String[]{${a.map((s) => JSON.stringify(s)).join(", ")}}`;
  const java = `new Pack(${JSON.stringify(id)}, ${googleTv}, ${JSON.stringify(fp)}, ${sdk}, ${JSON.stringify(lang)}, ACC, RM, CT, OK, ${q(gRemove)}, ${q(lOk)}${googleTv ? `, ${q(gSwitch)}, ${q(lTitle)}, ${JSON.stringify(lActivity)}` : ""}),`;
  return { verdict, pack: { id, googleTv, fingerprintPrefix: fp, sdk, language: lang, gRemove, lOk, gSwitch, lTitle, lActivity, labels }, java: verdict === "READY_FOR_CODE_REVIEW" ? java : "", checks,
    note: "PROPOSAL ONLY. Not added to Selectors.java by this tool. Even with READY_FOR_CODE_REVIEW: code review + JVM tests + a separately approved pilot with DISPOSABLE accounts before anything is pressed on a hotel TV." };
}

/**
 * The SAME pack in another UI language of the SAME firmware, from the firmware's own string tables: every pinned word
 * of a READY pack is looked up in the launcher strings (by value in the observed language) and replaced by that
 * resource's value in {@code toLang}. Refused when a word maps to zero or several values, a Settings role has no word,
 * or a whole-device phrase of {@code toLang} escapes the deny list. NOT observed on screen: the pilot must confirm it.
 */
export function derivePack(r, { strings, launcherStrings, toLang }) {
  if (!r || r.verdict !== "READY_FOR_CODE_REVIEW") return { verdict: "NO_PACK", reason: "SOURCE_PACK_NOT_READY" };
  const from = r.pack.language, S = parseStrings(strings ?? ""), L = parseStrings(launcherStrings ?? "");
  const why = [];
  const map = (w) => {
    const hits = [...new Set(Object.values(L).filter((x) => valueOf(x, from) === w).map((x) => valueOf(x, toLang)).filter(Boolean))];
    if (hits.length !== 1) { why.push(`«${w}» → ${JSON.stringify(hits)} in «${toLang}» (need exactly one)`); return null; }
    return hits[0];
  };
  const tr = (a) => a.map(map);
  const p = { ...r.pack, id: r.pack.id.replace(new RegExp(`-${from}$`), `-${toLang}`), language: toLang, gRemove: tr(r.pack.gRemove), lOk: tr(r.pack.lOk), gSwitch: tr(r.pack.gSwitch), lTitle: tr(r.pack.lTitle) };
  for (const [role, names] of Object.entries(ROLES)) if (!names.some((n) => valueOf(S[n], toLang))) why.push(`Settings role ${role}: no «${toLang}» word`);
  if (p.lOk.some((w) => w && (!REMOVE_WORD.test(w) || deniedLauncher(w)))) why.push(`button ${JSON.stringify(p.lOk)} is not a plain remove word`);
  if (p.gRemove.some((w) => w && !REMOVE_WORD.test(w))) why.push(`remove row ${JSON.stringify(p.gRemove)} is not a remove word`);
  if (p.gSwitch.some((w) => w && !SWITCH_WORD.test(w))) why.push(`switch row ${JSON.stringify(p.gSwitch)} is not the switch word`);
  if (p.lTitle.some((w) => w && !TITLE_WORD.test(w))) why.push(`title ${JSON.stringify(p.lTitle)} is not the remove-account title`);
  const uncovered = [];
  for (const [src, judge] of [[S, denied], [L, deniedLauncher]]) for (const x of Object.values(src)) {
    const en = x[""] ?? x.en; const v = valueOf(x, toLang);
    if (en && v && DENY_EN.some((d) => new RegExp(`\\b${d}`, "i").test(en)) && v.length <= 60 && !judge(v) && !uncovered.includes(v.toLowerCase())) uncovered.push(v.toLowerCase());
  }
  if (uncovered.length) why.push(`whole-device words of «${toLang}» NOT caught by the deny list: ${JSON.stringify(uncovered)}`);
  if (why.length) return { verdict: "NO_PACK", reason: why.join(" · ") };
  const q = (a) => `new String[]{${a.map((s) => JSON.stringify(s)).join(", ")}}`;
  const java = `new Pack(${JSON.stringify(p.id)}, ${p.googleTv}, ${JSON.stringify(p.fingerprintPrefix)}, ${p.sdk}, ${JSON.stringify(toLang)}, ACC, RM, CT, OK, ${q(p.gRemove)}, ${q(p.lOk)}${p.googleTv ? `, ${q(p.gSwitch)}, ${q(p.lTitle)}, ${JSON.stringify(p.lActivity)}` : ""}),`;
  return { verdict: "DERIVED_FROM_FIRMWARE_STRINGS", pack: p, java, note: `Words of «${toLang}» taken from this firmware's string tables (same resources as the observed «${from}» pack); not observed on screen — the pilot confirms them in «${toLang}».` };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [ev, out, ...rest] = process.argv.slice(2);
  if (!ev || !out) { console.error("usage: make-selector-pack.mjs <evidence dir> <out dir> [--strings f] [--launcher-strings f]"); process.exit(2); }
  const opt = (k) => { const i = rest.indexOf(k); return i >= 0 && rest[i + 1] ? readFileSync(rest[i + 1], "utf8") : null; };
  if (!existsSync(ev) || !readdirSync(ev).includes("A1-A3-device-locale.txt")) { console.error(`REFUSED: ${ev} is not an evidence folder of the read-only procedure`); process.exit(2); }
  if (readdirSync(ev).includes("salt.txt")) console.error("NOTE: salt.txt is in the evidence folder — it must stay on the technician's PC; it is not read.");
  const r = makePack(ev, { strings: opt("--strings"), launcherStrings: opt("--launcher-strings") });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "selector-pack-proposal.json"), JSON.stringify(r, null, 2) + "\n");
  const txt = [`VERDICT: ${r.verdict}${r.reason ? " (" + r.reason + ")" : ""}`, ...r.checks.map((c) => `${c.state.padEnd(8)} ${c.id}  ${c.detail}`), "", r.java ? "proposed line for Selectors.PACKS:\n  " + r.java : "", "", r.note ?? ""].join("\n");
  writeFileSync(join(out, "selector-pack-proposal.txt"), txt + "\n");
  console.log(txt);
  const dl = (() => { const i = rest.indexOf("--derive-lang"); return i >= 0 ? rest[i + 1] : null; })();
  if (dl) {
    const d = derivePack(r, { strings: opt("--strings"), launcherStrings: opt("--launcher-strings"), toLang: dl });
    const t2 = [`DERIVED (${dl}): ${d.verdict}${d.reason ? " (" + d.reason + ")" : ""}`, d.java ? "proposed line for Selectors.PACKS:\n  " + d.java : "", d.note ?? ""].join("\n");
    writeFileSync(join(out, `selector-pack-proposal-${dl}.txt`), t2 + "\n");
    console.log("\n" + t2);
  }
  process.exit(r.verdict === "NO_PACK" ? 1 : 0);
}
