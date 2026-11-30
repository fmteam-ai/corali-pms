// v206: the home-page action list (arrivals, departures, room TVs, defects). The SQL lives in
// scripts/action-center-load.mjs (tested on the real schema); scripts/action-center-core.mjs builds the items.
import { db } from "@/lib/db";
import { buildActionItems, type ActionItem } from "../scripts/action-center-core.mjs";
import { loadActionRows } from "../scripts/action-center-load.mjs";

export async function loadActionItems(ownerId: string, lang: "el" | "en", now = Date.now()): Promise<{ items: ActionItem[]; failed: string[] }> {
  const { input, failed } = await loadActionRows((sql, values) => db().query(sql, values), ownerId, now);
  return { items: buildActionItems(input, lang, now), failed };
}
