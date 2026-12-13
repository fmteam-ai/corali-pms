// Social Manager · Video & Reels — render job queue (database side), shared by the PMS and the render worker
// (scripts/run-video-render.mjs). `pool` = { query(sql, params) } (pg Pool or PGlite wrapper). Rules:
//  • a job is keyed by (owner, recipe hash, kind): requesting the same render twice returns the same job (idempotent);
//    a failed job may be re-queued; a done job is never rendered again;
//  • the job carries a SNAPSHOT of the recipe and of the source versions it was requested for; before rendering the
//    worker re-reads the sources — anything changed or no longer usable → the job fails (no silent «render B»);
//  • claim = one statement (FOR UPDATE SKIP LOCKED) with a lease; a crashed run's job is taken again after its lease
//    (at most VIDEO_MAX_ATTEMPTS); progress / completion are written only under the lease;
//  • guards before any work: marketing kill switch «all», the daily render budget (VIDEO_RENDER_DAILY_MAX).
//  • the final render becomes an S2 asset (kind 'video', origin 'upload', origin_ref 'render:<hash>') whose usability
//    also requires every source to be usable (marketing_asset_sources) — see assets-core isAssetUsable.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assetUsableRow } from "./social-publish-core.mjs";
import { basicWrap, buildRenderArgs, hasRoom, mediaPath, parseProgress, posterArgs, probeFile, recipeDuration, runProcess, validateForPlatform, problemText } from "./video-core.mjs";

export const VIDEO_LEASE_MS = 15 * 60_000;
export const VIDEO_MAX_ATTEMPTS = 3;
export const DEFAULT_RENDER_DAILY_MAX = 40; // final renders per day (VIDEO_RENDER_DAILY_MAX)
export const DEFAULT_PREVIEW_DAILY_MAX = 80; // preview renders per day, whole hotel (VIDEO_PREVIEW_DAILY_MAX)
export const DEFAULT_PREVIEW_USER_DAILY_MAX = 30; // preview requests per staff member per day
export const PREVIEW_KEEP_MS = 7 * 86_400_000;

const parse = (s, d) => { try { return JSON.parse(String(s ?? "")) ?? d; } catch { return d; } };

/** Source facts for the hash / snapshot: [{ id, version, sha256 }] of the given asset ids (owner-scoped). */
export async function sourceVersions(pool, owner, ids) {
  if (!ids.length) return [];
  const r = await pool.query(`SELECT id,version,sha256 FROM marketing_assets WHERE owner_id=$1 AND id=ANY($2::bigint[]) ORDER BY id`, [owner, ids]);
  return r.rows.map((x) => ({ id: Number(x.id), version: Number(x.version), sha256: String(x.sha256 ?? "") }));
}

/**
 * Queue a render (idempotent by recipe hash + kind). Returns the job row. A failed / cancelled job is re-queued with
 * fresh attempts; a queued / running / done job is returned as it is.
 */
export async function enqueueRender(pool, { owner, recipeId, recipeHash, recipe, sources, kind, requestedBy, now = Date.now() }) {
  if (kind !== "preview" && kind !== "final") throw Error("INVALID_KIND");
  if (!(Number(requestedBy) > 0)) throw Error("ACTOR_NOT_PERSON");
  await pool.query(
    `INSERT INTO video_render_jobs(owner_id,recipe_id,recipe_hash,recipe_json,sources_json,kind,status,progress,attempts,requested_by,created_at,updated_at)
     VALUES($1,$2,$3,$4,$5,$6,'queued',0,0,$7,$8,$8) ON CONFLICT (owner_id,recipe_hash,kind) DO NOTHING`,
    [owner, recipeId, recipeHash, JSON.stringify(recipe), JSON.stringify(sources), kind, requestedBy, now]);
  await pool.query(`UPDATE video_render_jobs SET status='queued',progress=0,attempts=0,error=NULL,lease_owner=NULL,lease_until=NULL,requested_by=$4,updated_at=$5
    WHERE owner_id=$1 AND recipe_hash=$2 AND kind=$3 AND (status IN ('failed','cancelled') OR (kind='preview' AND status='done' AND output_path IS NULL))`, [owner, recipeHash, kind, requestedBy, now]);
  return (await pool.query(`SELECT * FROM video_render_jobs WHERE owner_id=$1 AND recipe_hash=$2 AND kind=$3`, [owner, recipeHash, kind])).rows[0];
}

/** Renders started today (UTC day), of one kind or all — the daily budgets. */
export async function rendersToday(pool, owner, now = Date.now(), kind = null) {
  const day = now - (now % 86_400_000);
  return Number((await pool.query(`SELECT count(*)::int AS n FROM video_render_jobs WHERE owner_id=$1 AND started_at>=$2 AND ($3::text IS NULL OR kind=$3)`, [owner, day, kind])).rows[0]?.n ?? 0);
}

/** Kinds that may still start today: finals and previews have SEPARATE budgets (previews can never eat the finals'). */
export async function renderKindsAllowed(pool, owner, { now = Date.now(), dailyMax = DEFAULT_RENDER_DAILY_MAX, previewDailyMax = DEFAULT_PREVIEW_DAILY_MAX } = {}) {
  const kinds = [];
  if ((await rendersToday(pool, owner, now, "preview")) < previewDailyMax) kinds.push("preview");
  if ((await rendersToday(pool, owner, now, "final")) < dailyMax) kinds.push("final");
  return kinds;
}

/** Why no render may start now (null = it may). */
export async function renderBlocked(pool, owner, { now = Date.now(), dailyMax = DEFAULT_RENDER_DAILY_MAX, previewDailyMax = DEFAULT_PREVIEW_DAILY_MAX } = {}) {
  const k = (await pool.query(`SELECT 1 FROM marketing_kill_switches WHERE owner_id=$1 AND active AND scope='channel' AND scope_key='all'`, [owner])).rows.length;
  if (k) return "KILL_SWITCH";
  if (!(await renderKindsAllowed(pool, owner, { now, dailyMax, previewDailyMax })).length) return "DAILY_BUDGET";
  return null;
}

/** Preview requests of one staff member today (the per-user limit, checked when a preview is requested). */
export async function previewsRequestedToday(pool, owner, userId, now = Date.now()) {
  const day = now - (now % 86_400_000);
  return Number((await pool.query(`SELECT count(*)::int AS n FROM video_render_jobs WHERE owner_id=$1 AND kind='preview' AND requested_by=$2 AND created_at>=$3`, [owner, userId, day])).rows[0]?.n ?? 0);
}

/** Atomic claim of ONE job (previews first): queued, or running with an expired lease, attempts left. */
export async function claimRenderJob(pool, { owner, workerId, now = Date.now(), leaseMs = VIDEO_LEASE_MS, kinds = ["preview", "final"] }) {
  // A crashed run's job whose attempts are used up is failed (never rendered a 4th time).
  await pool.query(`UPDATE video_render_jobs SET status='failed',error='Η επεξεργασία διακόπηκε επανειλημμένα.',lease_owner=NULL,lease_until=NULL,updated_at=$2
    WHERE owner_id=$1 AND status='running' AND lease_until<$2 AND attempts>=${VIDEO_MAX_ATTEMPTS}`, [owner, now]);
  const r = await pool.query(
    `UPDATE video_render_jobs SET status='running',lease_owner=$3,lease_until=$4,attempts=attempts+1,started_at=COALESCE(started_at,$2),progress=0,updated_at=$2
     WHERE id IN (SELECT id FROM video_render_jobs WHERE owner_id=$1 AND kind=ANY($5::text[]) AND attempts<${VIDEO_MAX_ATTEMPTS} AND (status='queued' OR (status='running' AND lease_until<$2))
       ORDER BY CASE kind WHEN 'preview' THEN 0 ELSE 1 END, id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`,
    [owner, now, workerId, now + leaseMs, kinds]);
  return r.rows[0] ?? null;
}

export async function reportProgress(pool, { owner, id, workerId, progress, now = Date.now(), leaseMs = VIDEO_LEASE_MS }) {
  const p = Math.max(0, Math.min(99, Math.round(Number(progress) || 0)));
  return (await pool.query(`UPDATE video_render_jobs SET progress=$4,lease_until=$5,updated_at=$6 WHERE owner_id=$1 AND id=$2 AND lease_owner=$3 AND status='running' RETURNING id`, [owner, id, workerId, p, now + leaseMs, now])).rows.length > 0;
}

/** Failure: retried later (attempts left and `retry`), otherwise failed with the (Greek) reason. */
export async function failRenderJob(pool, { owner, id, workerId, error, retry = true, now = Date.now() }) {
  const r = await pool.query(`UPDATE video_render_jobs SET status=CASE WHEN $5::boolean AND attempts<${VIDEO_MAX_ATTEMPTS} THEN 'queued' ELSE 'failed' END,error=$4,lease_owner=NULL,lease_until=NULL,progress=0,updated_at=$6,finished_at=CASE WHEN $5::boolean AND attempts<${VIDEO_MAX_ATTEMPTS} THEN NULL ELSE $6::bigint END
    WHERE owner_id=$1 AND id=$2 AND lease_owner=$3 AND status='running' RETURNING status`, [owner, id, workerId, String(error ?? "").slice(0, 500), retry === true, now]);
  return r.rows[0]?.status ?? null;
}

/**
 * Before rendering: the sources now must be exactly the snapshot (same version and file hash) and usable (the final
 * render only; a preview may be made of assets still waiting for rights — it is never published). Returns null or a code.
 */
export async function checkSources(pool, owner, job, now = Date.now()) {
  const snap = parse(job.sources_json, []);
  const ids = snap.map((s) => Number(s.id));
  const rows = ids.length ? (await pool.query(`SELECT id,version,sha256,status,confirmed_by,licence_expires_at,needs_location_strip,kind FROM marketing_assets WHERE owner_id=$1 AND id=ANY($2::bigint[])`, [owner, ids])).rows : [];
  for (const s of snap) {
    const r = rows.find((x) => Number(x.id) === Number(s.id));
    if (!r || Number(r.version) !== Number(s.version) || String(r.sha256 ?? "") !== String(s.sha256 ?? "")) return "SOURCES_CHANGED";
    if (job.kind === "final" && !assetUsableRow(r, now)) return "SOURCE_NOT_USABLE";
  }
  return null;
}

/** Preview done: its file is kept on the job (staff preview only — never an asset, never public). */
export async function completePreview(pool, { owner, id, workerId, outputPath, durationMs, now = Date.now() }) {
  return (await pool.query(`UPDATE video_render_jobs SET status='done',progress=100,output_path=$4,duration_ms=$5,lease_owner=NULL,lease_until=NULL,finished_at=$6,updated_at=$6,error=NULL
    WHERE owner_id=$1 AND id=$2 AND lease_owner=$3 AND status='running' RETURNING id`, [owner, id, workerId, outputPath, durationMs, now])).rows.length > 0;
}

/**
 * Final render done: in ONE transaction (`tx(work)`, work gets a query function) the output becomes an S2 asset of
 * kind 'video' — APPROVED by the person who requested the final render, with rights derived from the sources (all
 * confirmed by people; the licence ends when the first source licence ends) and the sources recorded, so withdrawing
 * or expiring any source makes the render unusable too — and the job is marked done. Idempotent: a second call for
 * the same recipe hash returns the existing asset.
 */
export async function completeFinal(pool, tx, { owner, job, workerId, file, now = Date.now() }) {
  return tx(async (q) => {
    const ref = `render:${job.recipe_hash}`;
    const existing = (await q(`SELECT id FROM marketing_assets WHERE owner_id=$1 AND origin='upload' AND origin_ref=$2`, [owner, ref])).rows[0];
    let assetId = existing ? Number(existing.id) : 0;
    if (!assetId) {
      const snap = parse(job.sources_json, []);
      const ids = snap.map((s) => Number(s.id));
      const src = (await q(`SELECT id,creator,source,licence,licence_expires_at,people_pictured,consent_ref FROM marketing_assets WHERE owner_id=$1 AND id=ANY($2::bigint[]) ORDER BY id`, [owner, ids])).rows;
      const expiries = src.map((s) => s.licence_expires_at).filter((x) => x !== null && x !== undefined).map(Number);
      const people = src.some((s) => s.people_pictured === "yes") ? "yes" : "no";
      const consent = [...new Set(src.map((s) => String(s.consent_ref ?? "").trim()).filter(Boolean))].join("; ").slice(0, 300);
      const licence = [...new Set(src.map((s) => `#${s.id}: ${String(s.licence ?? "").trim()}`))].join("; ").slice(0, 300);
      const recipe = parse(job.recipe_json, {});
      const ins = await q(`INSERT INTO marketing_assets(owner_id,title,kind,origin,origin_ref,mime,byte_size,sha256,metadata_json,has_location,needs_location_strip,creator,source,licence,licence_expires_at,people_pictured,consent_ref,status,confirmed_by,confirmed_at,created_by,created_at,updated_at)
        VALUES($1,$2,'video','upload',$3,'video/mp4',$4,$5,$6,false,false,$7,$8,$9,$10,$11,$12,'APPROVED',$13,$14,$13,$14,$14) RETURNING id`,
        [owner, `Βίντεο ${recipe.platform ?? ""} · #${job.recipe_id}`.slice(0, 200), ref, file.bytes, file.sha256, JSON.stringify({ render: { jobId: Number(job.id), recipeHash: job.recipe_hash } }),
          "Corali — επεξεργασία βίντεο", `Παράγωγο από ${ids.map((i) => `#${i}`).join(", ")}`, licence || "Παράγωγο", expiries.length ? Math.min(...expiries) : null, people, people === "yes" ? (consent || "βλ. πηγές") : consent, Number(job.requested_by), now]);
      assetId = Number(ins.rows[0].id);
      for (const sid of ids) await q(`INSERT INTO marketing_asset_sources(owner_id,asset_id,source_asset_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [owner, assetId, sid]);
      await q(`INSERT INTO marketing_media_files(asset_id,owner_id,storage_path,poster_base64,probe_json,duration_ms,width,height,render_job_id,recipe_hash,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [assetId, owner, file.storagePath, file.posterBase64 ?? null, JSON.stringify(file.probe ?? {}), file.durationMs, file.width, file.height, Number(job.id), job.recipe_hash, now]);
      const snapRow = (await q(`SELECT id,status,creator,source,licence,licence_expires_at,people_pictured,consent_ref,confirmed_by,confirmed_at,version FROM marketing_assets WHERE owner_id=$1 AND id=$2`, [owner, assetId])).rows[0];
      await q(`INSERT INTO asset_versions(owner_id,asset_id,version,change,status,actor_kind,actor_id,snapshot_json,created_at) VALUES($1,$2,1,'registered','APPROVED','staff',$3,$4,$5)`, [owner, assetId, Number(job.requested_by), JSON.stringify({ ...snapRow, derivedFrom: ids }), now]);
    }
    const r = await q(`UPDATE video_render_jobs SET status='done',progress=100,output_asset_id=$4,output_path=$5,duration_ms=$6,lease_owner=NULL,lease_until=NULL,finished_at=$7,updated_at=$7,error=NULL
      WHERE owner_id=$1 AND id=$2 AND lease_owner=$3 AND status='running' RETURNING id`, [owner, Number(job.id), workerId, assetId, file.storagePath, file.durationMs, now]);
    if (!r.rows.length) {
      // Already completed (a retry after a lost answer): the same asset, nothing new. Otherwise another worker owns it.
      const done = (await q(`SELECT status,output_asset_id FROM video_render_jobs WHERE owner_id=$1 AND id=$2`, [owner, Number(job.id)])).rows[0];
      if (done?.status === "done" && Number(done.output_asset_id) === assetId) return assetId;
      throw Error("LEASE_LOST");
    }
    return assetId;
  });
}

/**
 * One worker step: guards (kill switch, daily budget, disk space), claim one job, check its sources, render it with
 * ffmpeg (args array, lowest priority, timeout), probe and check the output (final: against the platform preset),
 * store it (preview → job file; final → S2 asset) and clean the temp folder. Returns what happened (for the cron log).
 * `wrap` = wrapSegments of the transcription module when available (fallback: basicWrap).
 */
export async function processNextJob({ pool, tx, owner, bins, mediaRoot, fontFile, brand = null, workerId = randomUUID(), now = () => Date.now(), dailyMax = DEFAULT_RENDER_DAILY_MAX, previewDailyMax = DEFAULT_PREVIEW_DAILY_MAX, minFreeMb = 1024, timeoutMs = 30 * 60_000, wrap = basicWrap }) {
  const blocked = await renderBlocked(pool, owner, { now: now(), dailyMax, previewDailyMax });
  if (blocked) return { status: "skipped", reason: blocked };
  if (!hasRoom(mediaRoot, 0, minFreeMb) || !hasRoom(tmpdir(), 0, minFreeMb)) return { status: "skipped", reason: "DISK_SPACE" };
  const job = await claimRenderJob(pool, { owner, workerId, now: now(), kinds: await renderKindsAllowed(pool, owner, { now: now(), dailyMax, previewDailyMax }) });
  if (!job) return { status: "idle" };
  const id = Number(job.id);
  const fail = async (error, retry) => ({ status: await failRenderJob(pool, { owner, id, workerId, error, retry, now: now() }) ?? "lease_lost", id, error });
  const bad = await checkSources(pool, owner, job, now());
  if (bad === "SOURCES_CHANGED") return fail("Τα αρχεία πηγής άλλαξαν μετά το αίτημα — ζητήστε ξανά την επεξεργασία.", false);
  if (bad === "SOURCE_NOT_USABLE") return fail("Κάποιο αρχείο πηγής δεν έχει πλέον εγκεκριμένα δικαιώματα.", false);
  const recipe = JSON.parse(String(job.recipe_json));
  const preview = job.kind === "preview";
  const work = mkdtempSync(join(tmpdir(), "corali-render-"));
  try {
    const ids = [...new Set([...recipe.clips.map((c) => c.assetId), recipe.music?.assetId, recipe.logo?.assetId].filter((x) => Number(x) > 0))];
    const rows = (await pool.query(`SELECT a.id,a.kind,a.data_base64,a.public_data_base64,a.mime,m.storage_path,m.probe_json FROM marketing_assets a LEFT JOIN marketing_media_files m ON m.owner_id=a.owner_id AND m.asset_id=a.id WHERE a.owner_id=$1 AND a.id=ANY($2::bigint[])`, [owner, ids])).rows;
    const row = (assetId) => rows.find((r) => Number(r.id) === Number(assetId));
    const file = (assetId) => { const r = row(assetId); if (!r?.storage_path) throw Error("SOURCE_FILE_MISSING"); return mediaPath(mediaRoot, String(r.storage_path)); };
    const clips = recipe.clips.map((c) => { const r = row(c.assetId); let p = {}; try { p = JSON.parse(String(r?.probe_json ?? "{}")); } catch { p = {}; } return { path: file(c.assetId), hasAudio: p.hasAudio === true }; });
    const music = recipe.music ? { path: file(recipe.music.assetId) } : null;
    let logo = null;
    if (recipe.logo) {
      const r = row(recipe.logo.assetId), data = r?.public_data_base64 ?? r?.data_base64;
      if (!data || r.kind !== "image") throw Error("LOGO_MISSING");
      logo = { path: join(work, "logo.img") };
      writeFileSync(logo.path, Buffer.from(String(data), "base64"));
    }
    const text = (name, t) => { const p = join(work, name); writeFileSync(p, t, "utf8"); return p; };
    const segs = recipe.subtitles.mode === "burn" || recipe.subtitles.mode === "both" ? wrap(recipe.subtitles.segments, { maxChars: recipe.aspect === "16:9" ? 48 : 30, maxLines: 2 }) : [];
    const texts = { overlays: recipe.overlays.map((o, i) => text(`o${i}.txt`, o.text)), subtitles: segs.map((g, i) => text(`s${i}.txt`, g.text)), endCard: recipe.endCard ? text("end.txt", recipe.endCard.text) : null };
    const out = join(work, "out.mp4");
    const b = buildRenderArgs(recipe, { clips, music, logo, texts, subtitleCues: segs, fontFile, brand, output: out, preview, threads: 2 });
    let last = 0;
    const r = await runProcess(bins.ffmpeg, b.args, { timeoutMs, onStdout: (chunk) => {
      const f = parseProgress(chunk, b.durationSec);
      if (f !== null && now() - last > 3000) { last = now(); reportProgress(pool, { owner, id, workerId, progress: f * 100, now: now() }).catch(() => undefined); }
    } });
    if (r.code !== 0) return fail(`Η επεξεργασία απέτυχε (ffmpeg ${r.code}).`, true);
    const facts = await probeFile(bins.ffprobe, out);
    const bytes = statSync(out).size;
    if (!preview) {
      const problems = validateForPlatform({ ...facts, bytes }, recipe.platform);
      if (problems.length) return fail(problems.map((p) => problemText(p, "el")).join(" "), false);
    }
    if (facts.hasLocation) return fail("Το αποτέλεσμα έχει στοιχεία τοποθεσίας.", false);
    const dir = preview ? "previews" : "renders";
    mkdirSync(join(mediaRoot, dir), { recursive: true });
    const name = `${String(job.recipe_hash).slice(0, 40)}-${job.kind}.mp4`, rel = `${dir}/${name}`;
    renameOrCopy(out, join(mediaRoot, rel));
    if (preview) {
      await completePreview(pool, { owner, id, workerId, outputPath: rel, durationMs: Math.round((facts.durationSec ?? recipeDuration(recipe)) * 1000), now: now() });
      return { status: "done", id, kind: "preview" };
    }
    const poster = join(work, "poster.jpg");
    const pr = await runProcess(bins.ffmpeg, posterArgs(join(mediaRoot, rel), poster, recipe.cover.time), { timeoutMs: 60_000 });
    const posterBase64 = pr.code === 0 ? readFileSync(poster).toString("base64") : null;
    const sha256 = createHash("sha256").update(readFileSync(join(mediaRoot, rel))).digest("hex");
    const assetId = await completeFinal(pool, tx, { owner, job, workerId, now: now(), file: { storagePath: rel, bytes, sha256, posterBase64, probe: facts, durationMs: Math.round((facts.durationSec ?? 0) * 1000), width: facts.width ?? 0, height: facts.height ?? 0 } });
    return { status: "done", id, kind: "final", assetId };
  } catch (e) {
    return fail(`Η επεξεργασία απέτυχε: ${String(e?.message ?? e).slice(0, 200)}`, !/MISSING|UNSAFE/.test(String(e?.message)));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function renameOrCopy(from, to) {
  try { renameSync(from, to); } catch { writeFileSync(to, readFileSync(from)); }
}

/**
 * Housekeeping on every worker run: upload sessions left open past their expiry are closed and their partial files
 * removed (a phone that never finished), plus stray work files older than a day. Returns the sessions closed.
 */
export async function cleanupExpiredUploads(pool, owner, mediaRoot, now = Date.now()) {
  const rows = (await pool.query(`UPDATE video_upload_sessions SET status='failed',error='EXPIRED',updated_at=$2 WHERE owner_id=$1 AND status='open' AND expires_at<$2 RETURNING temp_name`, [owner, now])).rows;
  for (const r of rows) { try { rmSync(mediaPath(mediaRoot, String(r.temp_name)), { force: true }); } catch { /* unsafe name: ignore */ } }
  try {
    const open = new Set((await pool.query(`SELECT temp_name FROM video_upload_sessions WHERE owner_id=$1 AND status='open'`, [owner])).rows.map((r) => String(r.temp_name)));
    const dir = join(mediaRoot, "uploads");
    for (const f of readdirSync(dir)) if (/^(part|clean|poster)-/.test(f) && !open.has(`uploads/${f}`) && statSync(join(dir, f)).mtimeMs < now - 86_400_000) rmSync(join(dir, f), { force: true });
  } catch { /* no folder yet */ }
  return rows.length;
}

/**
 * Disk housekeeping (worker): preview files older than PREVIEW_KEEP_MS are deleted (the job keeps its row, without a
 * file); a final render SUPERSEDED by a newer final of the same recipe, older than PREVIEW_KEEP_MS and referenced by no
 * Content Studio item and no social post, is withdrawn (system, «αντικαταστάθηκε») and its file deleted.
 */
export async function cleanupOldRenders(pool, owner, mediaRoot, now = Date.now()) {
  const cut = now - PREVIEW_KEEP_MS;
  let previews = 0, finals = 0;
  for (const r of (await pool.query(`SELECT id,output_path FROM video_render_jobs WHERE owner_id=$1 AND kind='preview' AND status='done' AND output_path IS NOT NULL AND COALESCE(finished_at,updated_at)<$2`, [owner, cut])).rows) {
    try { rmSync(mediaPath(mediaRoot, String(r.output_path)), { force: true }); } catch { /* unsafe path: leave */ }
    await pool.query(`UPDATE video_render_jobs SET output_path=NULL,updated_at=$3 WHERE owner_id=$1 AND id=$2`, [owner, Number(r.id), now]);
    previews += 1;
  }
  const old = (await pool.query(`SELECT j.output_asset_id AS asset_id,m.storage_path,a.version FROM video_render_jobs j
      JOIN marketing_assets a ON a.owner_id=j.owner_id AND a.id=j.output_asset_id JOIN marketing_media_files m ON m.owner_id=a.owner_id AND m.asset_id=a.id
     WHERE j.owner_id=$1 AND j.kind='final' AND j.status='done' AND a.status<>'WITHDRAWN' AND a.created_at<$2
       AND EXISTS (SELECT 1 FROM video_render_jobs n WHERE n.owner_id=j.owner_id AND n.recipe_id=j.recipe_id AND n.kind='final' AND n.status='done' AND n.id>j.id)
       AND NOT EXISTS (SELECT 1 FROM content_items c WHERE c.owner_id=j.owner_id AND c.asset_id=j.output_asset_id)
       AND NOT EXISTS (SELECT 1 FROM social_posts p WHERE p.owner_id=j.owner_id AND p.asset_id=j.output_asset_id)`, [owner, cut])).rows;
  for (const r of old) {
    const id = Number(r.asset_id), version = Number(r.version) + 1;
    const u = await pool.query(`UPDATE marketing_assets SET status='WITHDRAWN',withdrawn_at=$3,withdrawn_reason='Αντικαταστάθηκε από νεότερη επεξεργασία· το αρχείο διαγράφηκε.',version=$4,updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status<>'WITHDRAWN' RETURNING id`, [owner, id, now, version]);
    if (!u.rows.length) continue;
    await pool.query(`INSERT INTO asset_versions(owner_id,asset_id,version,change,status,actor_kind,actor_id,snapshot_json,created_at) VALUES($1,$2,$3,'withdrawn','WITHDRAWN','system',NULL,$4,$5) ON CONFLICT DO NOTHING`, [owner, id, version, JSON.stringify({ reason: "superseded_render" }), now]);
    try { rmSync(mediaPath(mediaRoot, String(r.storage_path)), { force: true }); } catch { /* unsafe path: leave */ }
    finals += 1;
  }
  return { previews, finals };
}
