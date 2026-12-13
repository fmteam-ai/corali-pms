// Owner 13/12/2026 («ρύθμιση για ελάχιστη και μέγιστη ένταση»): the request shape of a room's sound policy and of the
// hotel's preset (PMS → Corali TV → Ήχος). minVolume is optional (null = no minimum). The order min ≤ default ≤ max is
// required here — a wrong order is refused (INVALID_INPUT), never silently rearranged behind the person's back.
import { z } from "zod";

const pct = z.number().int().min(0).max(100);

/**
 * min ≤ default ≤ max, each only when set; and a minimum only together with a maximum (the limits are enforced by one
 * switch that needs the maximum — scripts/tv-command-core.mjs normalizeSoundPolicy; a minimum alone would never apply).
 */
export function volumeOrderOk(p: { defaultVolume: number | null; minVolume?: number | null; maxVolume: number | null }): boolean {
  const lo = p.minVolume ?? null, d = p.defaultVolume, hi = p.maxVolume;
  if (lo !== null && hi === null) return false;
  if (lo !== null && hi !== null && lo > hi) return false;
  if (lo !== null && d !== null && d < lo) return false;
  if (hi !== null && d !== null && d > hi) return false;
  return true;
}

export const soundPolicyInput = z.object({ defaultVolume: pct.nullable(), minVolume: pct.nullable().optional(), maxVolume: pct.nullable(), enforceMax: z.boolean() }).refine(volumeOrderOk);
export const soundPresetInput = z.object({ defaultVolume: pct, minVolume: pct.nullable().optional(), maxVolume: pct, enforceMax: z.boolean() }).refine(volumeOrderOk);
