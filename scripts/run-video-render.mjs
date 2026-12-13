// Video & Reels render worker (PMS instance only). cPanel cron every minute:
//   cd /home/corali/apps/corali-pms && /usr/bin/nice -n 19 /usr/bin/node --env-file=runtime.env scripts/run-video-render.mjs
// At most ONE render at a time (job lease «video-render» + the queue's own row lease): a run that finds another one
// rendering exits at once. Each run renders at most one job (previews first) with ffmpeg at the lowest CPU priority,
// a timeout, a disk-space guard and a temp folder that is always removed. Respects the marketing kill switch «all» and
// the daily render budget (VIDEO_RENDER_DAILY_MAX). Nothing is published here: a final render becomes an S2 asset that
// still needs the owner's approval of the Content Studio item (and the publisher's own guards).
// Imports only packaged scripts/*.mjs (tests exercise scripts/video-render-core.mjs with PGlite + real ffmpeg).
import process from "node:process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { databaseSsl } from "./database-config.mjs";
import { claimLease, releaseLease, renewLease } from "./job-control-core.mjs";
import { mediaDir, mediaLimits, resolveBinaries } from "./video-core.mjs";
import { DEFAULT_PREVIEW_DAILY_MAX, DEFAULT_RENDER_DAILY_MAX, cleanupExpiredUploads, cleanupOldRenders, processNextJob } from "./video-render-core.mjs";

if (!process.env.DATABASE_URL) throw Error("DATABASE_URL is required");
const owner = process.env.PMS_OWNER_ID ?? "hotel-corali";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fontFile = [process.env.VIDEO_FONT_FILE, join(root, "public/fonts/DejaVuSans.ttf")].find((f) => f && f.startsWith("/") && existsSync(f));
if (!fontFile) throw Error("No font for video text (public/fonts/DejaVuSans.ttf or VIDEO_FONT_FILE)");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: databaseSsl(), max: 2 });
const holder = `${process.pid}:${Math.random().toString(36).slice(2, 10)}`;
const LEASE = "video-render", TTL = 20 * 60_000;
try {
  const fence = await claimLease(pool, owner, LEASE, holder, TTL);
  if (!fence) { console.log("video render: another run is rendering — nothing to do"); }
  else {
    const keep = setInterval(() => { renewLease(pool, owner, LEASE, holder, TTL, Date.now(), fence).catch(() => undefined); }, 60_000);
    try {
      const brandRow = (await pool.query(`SELECT profile_json FROM brand_profiles WHERE owner_id=$1`, [owner])).rows[0];
      let brand = null;
      try { brand = brandRow ? JSON.parse(brandRow.profile_json) : null; } catch { brand = null; }
      const tx = async (work) => {
        const c = await pool.connect();
        try { await c.query("BEGIN"); const v = await work((sql, p) => c.query(sql, p)); await c.query("COMMIT"); return v; }
        catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; } finally { c.release(); }
      };
      await cleanupExpiredUploads(pool, owner, mediaDir(process.env)).catch((e) => console.error(`video uploads cleanup: ${e?.message ?? e}`));
      await cleanupOldRenders(pool, owner, mediaDir(process.env)).catch((e) => console.error(`video renders cleanup: ${e?.message ?? e}`));
      const r = await processNextJob({
        pool, tx, owner, bins: await resolveBinaries(process.env, root), mediaRoot: mediaDir(process.env), fontFile, brand,
        dailyMax: Number(process.env.VIDEO_RENDER_DAILY_MAX) > 0 ? Number(process.env.VIDEO_RENDER_DAILY_MAX) : DEFAULT_RENDER_DAILY_MAX,
        previewDailyMax: Number(process.env.VIDEO_PREVIEW_DAILY_MAX) > 0 ? Number(process.env.VIDEO_PREVIEW_DAILY_MAX) : DEFAULT_PREVIEW_DAILY_MAX,
        minFreeMb: mediaLimits(process.env).minFreeMb, timeoutMs: Number(process.env.VIDEO_RENDER_TIMEOUT_MS) > 0 ? Number(process.env.VIDEO_RENDER_TIMEOUT_MS) : 30 * 60_000,
      });
      console.log(`video render: ${JSON.stringify(r)}`);
      if (r.status === "failed") process.exitCode = 1;
    } finally {
      clearInterval(keep);
      await releaseLease(pool, owner, LEASE, holder).catch(() => undefined);
    }
  }
} finally {
  await pool.end();
}
