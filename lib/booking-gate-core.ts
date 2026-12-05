// D-21 / T27 (commercial 2027, Κύμα 0): two booking engines (Reseliva on the website + the PMS booking engine) without
// proven shared availability can sell the same room twice. Until the migration to Channex, the PMS booking engine does
// not take bookings in production unless shared availability is proven.
// Modes (env PUBLIC_BOOKING_MODE): "closed" — never; "open" — always (pms-test / after the owner's approval);
// "auto" (default) — only while the Channex read-backs (availability+rates and restrictions) are recent and fully match.
// Alias-free so tests can import it.

export type BookingMode = "open" | "closed" | "auto";
export type GateReason = "MODE_OPEN" | "MODE_CLOSED" | "NOT_PRODUCTION" | "SHARED_AVAILABILITY_PROVEN" | "NO_CHANNEL_PROOF" | "CHANNEL_PROOF_STALE" | "CHANNEL_PROOF_FAILED";
export type ReadbackRun = { kind: string; ran_at: number | string; status: string };

export const PROOF_KINDS = ["ota_readback", "ota_restrictions_readback"] as const;
export const PROOF_MAX_AGE_MS = 2 * 60 * 60_000;

export function bookingMode(value: unknown): BookingMode {
  const v = String(value ?? "").trim().toLowerCase();
  return v === "open" || v === "closed" ? v : "auto";
}

/** Whether the public booking engine may create bookings now, and why. */
export function bookingGate(input: { mode: BookingMode; production: boolean; latest: ReadbackRun[]; now: number }): { open: boolean; reason: GateReason } {
  if (input.mode === "closed") return { open: false, reason: "MODE_CLOSED" };
  if (input.mode === "open") return { open: true, reason: "MODE_OPEN" };
  if (!input.production) return { open: true, reason: "NOT_PRODUCTION" };
  for (const kind of PROOF_KINDS) {
    const run = input.latest.filter((r) => r.kind === kind).sort((a, b) => Number(b.ran_at) - Number(a.ran_at))[0];
    if (!run) return { open: false, reason: "NO_CHANNEL_PROOF" };
    if (input.now - Number(run.ran_at) > PROOF_MAX_AGE_MS) return { open: false, reason: "CHANNEL_PROOF_STALE" };
    if (run.status !== "ok") return { open: false, reason: "CHANNEL_PROOF_FAILED" };
  }
  return { open: true, reason: "SHARED_AVAILABILITY_PROVEN" };
}

/** Latest read-back run per proof kind (one row each). */
export const LATEST_PROOF_SQL = `SELECT DISTINCT ON (kind) kind,ran_at,status FROM reconciliation_runs WHERE owner_id=$1 AND kind=ANY($2::text[]) ORDER BY kind,ran_at DESC`;

export async function loadBookingGate(q: (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>, ownerId: string, mode: BookingMode, production: boolean, now = Date.now()) {
  if (mode !== "auto" || !production) return bookingGate({ mode, production, latest: [], now });
  const rows = await q(LATEST_PROOF_SQL, [ownerId, [...PROOF_KINDS]]).then((r) => r.rows as unknown as ReadbackRun[]).catch(() => []);
  return bookingGate({ mode, production, latest: rows, now });
}
