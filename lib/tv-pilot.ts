// v207 PILOT: Corali TV 1.22 to ONE room, test environment only (owner approval 1/12/2026). See TV_APP_PILOT.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { db } from "@/lib/db";
import { TV_APP_PILOT } from "../scripts/tv-command-core.mjs";

let fileOk: { at: number; ok: boolean } | null = null;
/** The signed 1.22 file is in public/downloads with exactly the pinned SHA-256 (checked at most every 5 minutes). */
async function pilotFileOk(): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(TV_APP_PILOT.sha256)) return false;
  if (fileOk && Date.now() - fileOk.at < 5 * 60_000) return fileOk.ok;
  let ok = false;
  try { ok = createHash("sha256").update(await readFile(path.join(process.cwd(), "public", "downloads", TV_APP_PILOT.file))).digest("hex") === TV_APP_PILOT.sha256; } catch { ok = false; }
  fileOk = { at: Date.now(), ok };
  return ok;
}
/** The database is a Corali TEST environment of this owner (the marker table never exists in production). */
async function isTestEnvironment(ownerId: string): Promise<boolean> {
  try { return Boolean((await db().query(`SELECT 1 FROM corali_test_environment WHERE owner_id=$1`, [ownerId])).rowCount); } catch { return false; }
}
/** May the 1.22 pilot be offered / delivered here? */
export async function pilotAvailable(ownerId: string): Promise<boolean> {
  return (await isTestEnvironment(ownerId)) && (await pilotFileOk());
}
export { TV_APP_PILOT };
