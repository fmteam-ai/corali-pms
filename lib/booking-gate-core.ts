// D-21 / T27 (commercial 2027, Κύμα 0): two booking engines (Reseliva on the website + the PMS booking engine) without
// proven shared availability can sell the same room twice. Until the migration to Channex, the PMS booking engine does
// not take bookings unless shared availability is proven.
// Modes (env PUBLIC_BOOKING_MODE): "closed" — never; "open" — always (pms-test / after the owner's approval);
// "auto" (default, every environment) — only while BOTH Channex read-backs (availability, and restrictions/rates) are
// recent, actually compared days (MATCHED > 0) and fully reconciled, and only for stays inside the read-back window.
// Red team W0 (H1, L4, L5, M2): status "ok" alone is not proof (a run that checked nothing is "ok"); NaN/future
// timestamps are stale; non-production is not a reason to open; stays beyond the read-back window are not proven.
// Alias-free so tests can import it.

export type BookingMode = "open" | "closed" | "auto";
export type GateReason = "MODE_OPEN" | "MODE_CLOSED" | "SHARED_AVAILABILITY_PROVEN" | "NO_CHANNEL_PROOF" | "CHANNEL_PROOF_STALE" | "CHANNEL_PROOF_FAILED" | "CHANNEL_PROOF_EMPTY" | "BEYOND_PROOF_HORIZON";
export type ReadbackRun = { kind: string; ran_at: number | string; status: string; totals_json?: string | Record<string, unknown> | null };

export const PROOF_KINDS = ["ota_readback", "ota_restrictions_readback"] as const;
export const PROOF_MAX_AGE_MS = 2 * 60 * 60_000;
/** The read-backs cover today … today+400 (READBACK_HORIZON_DAYS in scripts/channel-core.mjs; equal by test).
 *  Directive 2027 §3: sales at least 365 days ahead are not limited by the proof window. */
export const PROOF_HORIZON_DAYS = 400;

export function bookingMode(value: unknown): BookingMode {
  const v = String(value ?? "").trim().toLowerCase();
  return v === "open" || v === "closed" ? v : "auto";
}

function totalsOf(run: ReadbackRun): Record<string, unknown> {
  const t = run.totals_json;
  if (t && typeof t === "object") return t;
  try { const v = JSON.parse(String(t ?? "{}")); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}

/** Whether the public booking engine may create bookings now, and why. */
export function bookingGate(input: { mode: BookingMode; latest: ReadbackRun[]; now: number }): { open: boolean; reason: GateReason } {
  if (input.mode === "closed") return { open: false, reason: "MODE_CLOSED" };
  if (input.mode === "open") return { open: true, reason: "MODE_OPEN" };
  for (const kind of PROOF_KINDS) {
    const runs = input.latest.filter((r) => r.kind === kind);
    if (!runs.length) return { open: false, reason: "NO_CHANNEL_PROOF" };
    const run = runs.sort((a, b) => Number(b.ran_at) - Number(a.ran_at))[0];
    const at = Number(run.ran_at);
    if (!Number.isFinite(at) || at > input.now + 60_000 || input.now - at > PROOF_MAX_AGE_MS) return { open: false, reason: "CHANNEL_PROOF_STALE" };
    if (run.status !== "ok") return { open: false, reason: "CHANNEL_PROOF_FAILED" };
    const totals = totalsOf(run);
    if (totals.fullyReconciled !== true) return { open: false, reason: "CHANNEL_PROOF_FAILED" };
    if (!(Number(totals.MATCHED) > 0)) return { open: false, reason: "CHANNEL_PROOF_EMPTY" };
  }
  return { open: true, reason: "SHARED_AVAILABILITY_PROVEN" };
}

const plusDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The gate for one stay: a proven gate still refuses a stay that ends after the read-back window. */
export function gateForStay(gate: { open: boolean; reason: GateReason }, checkOut: string, today: string): { open: boolean; reason: GateReason } {
  if (!gate.open || gate.reason !== "SHARED_AVAILABILITY_PROVEN") return gate;
  return checkOut <= plusDays(today, PROOF_HORIZON_DAYS) ? gate : { open: false, reason: "BEYOND_PROOF_HORIZON" };
}

/** Latest read-back run per proof kind (one row each). */
export const LATEST_PROOF_SQL = `SELECT DISTINCT ON (kind) kind,ran_at,status,totals_json FROM reconciliation_runs WHERE owner_id=$1 AND kind=ANY($2::text[]) ORDER BY kind,ran_at DESC`;

export async function loadBookingGate(q: (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>, ownerId: string, mode: BookingMode, now = Date.now()) {
  if (mode !== "auto") return bookingGate({ mode, latest: [], now });
  const rows = await q(LATEST_PROOF_SQL, [ownerId, [...PROOF_KINDS]]).then((r) => r.rows as unknown as ReadbackRun[]).catch(() => []);
  return bookingGate({ mode, latest: rows, now });
}
