// v207 PILOT: one Corali TV build to ONE room (1.21 → 1.23 failed on the Xiaomi 113 and is OFF; next: from 1.24), test environment only (owner approval 1/12/2026). See TV_APP_PILOT.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { db } from "@/lib/db";
import { STREAM_INSTALL_MIN_VERSION, TV_APP_PILOT } from "../scripts/tv-command-core.mjs";

let fileOk: { at: number; ok: boolean } | null = null;
/** The signed pilot file is in public/downloads with exactly the pinned SHA-256 (checked at most every 5 minutes). */
async function pilotFileOk(): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(TV_APP_PILOT.sha256)) return false;
  if (fileOk && Date.now() - fileOk.at < 5 * 60_000) return fileOk.ok;
  let ok = false;
  try { ok = createHash("sha256").update(await readFile(path.join(process.cwd(), "public", "downloads", TV_APP_PILOT.file))).digest("hex") === TV_APP_PILOT.sha256; } catch { ok = false; }
  fileOk = { at: Date.now(), ok };
  return ok;
}
/** The database is a Corali TEST environment of this owner (the marker table never exists in production). */
export async function isTestEnvironment(ownerId: string): Promise<boolean> {
  try {
    // the table exists only in TEST databases (checked first: no error line in the production database log)
    if (!(await db().query(`SELECT to_regclass('public.corali_test_environment') AS t`)).rows[0]?.t) return false;
    return Boolean((await db().query(`SELECT 1 FROM public.corali_test_environment WHERE owner_id=$1`, [ownerId])).rowCount);
  } catch { return false; }
}
/** May the pilot be offered / delivered here? */
export async function pilotAvailable(ownerId: string): Promise<boolean> {
  // v207: only from an app that streams its update (1.24+) — the 1.21 → 1.23 pilot failed on the Xiaomi 113 (§13.4)
  if (TV_APP_PILOT.fromVersion < STREAM_INSTALL_MIN_VERSION) return false;
  return (await isTestEnvironment(ownerId)) && (await pilotFileOk());
}
export { TV_APP_PILOT };

/** The pilot is for ONE room: another room already has a waiting / delivered / successful pilot command. */
export async function pilotRoomTaken(ownerId: string, roomId: number, includePending = true): Promise<string | null> {
  // at hand-out (includePending=false): two rooms queued at the same moment → the first one delivered wins
  const statuses = includePending ? ["PENDING", "DELIVERED", "EXECUTED", "UNVERIFIED"] : ["DELIVERED", "EXECUTED", "UNVERIFIED"];
  const r = (await db().query(
    `SELECT r.code FROM tv_screen_commands c JOIN rooms r ON r.owner_id=c.owner_id AND r.id=c.room_id
      WHERE c.owner_id=$1 AND c.command='APP_UPDATE' AND c.value=$2 AND c.room_id<>$3 AND c.status = ANY($4::text[]) LIMIT 1`,
    [ownerId, TV_APP_PILOT.versionCode, roomId, statuses],
  )).rows[0];
  return r ? String(r.code) : null;
}
