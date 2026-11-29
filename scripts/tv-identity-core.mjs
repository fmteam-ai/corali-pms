// v206 (Phase 1): Corali TV installation identity — pure rules shared by the setup exchange, the 20-second check,
// the check-out clearing (claim / authorize / report) and the PMS. HORIZON and Xiaomi TVs use the same rules.
//
// • The installation id is a random UUID the app creates once in its private storage (Corali TV ≥ 1.21). It is NOT a
//   hardware id and NOT a secret: the screen token stays the only authentication. It identifies ONE installation —
//   a reinstall or a data reset creates a new one, which needs a new, staff-authorised enrollment.
// • The binding (tv_screens.install_id + binding_version) says which installation is THE verified TV of a room. The
//   version changes on every enrollment / approval / reassignment; a baseline and a clearing job carry the version
//   they were made for, so an outdated one is never accepted as proof.
// • Only a VERIFIED installation (its id is the room's bound one AND it holds the current binding version) may run
//   the destructive check-out clearing. Everything else keeps the non-destructive functions (welcome screen,
//   messages, sound policy, commands) — except a MISMATCH: another installation / an old client using the token of
//   an enrolled TV, or an installation bound to another room. A mismatch gets nothing, changes nothing (no screen
//   state, no commands handed out, no clearing) and raises DEVICE_IDENTITY_MISMATCH for staff. Nothing is ever
//   revoked or deleted automatically.

/** Corali TV versionCode that sends an installation id (1.21). An app at/after it without one is a mismatch. */
export const IDENTITY_MIN_APP = 22;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A random (version 4) UUID in lower case, or null. */
export function normalizeInstallId(v) {
  if (typeof v !== "string" || v.length !== 36) return null;
  const x = v.toLowerCase();
  return UUID.test(x) ? x : null;
}

/** A binding version from the TV (0 … 10^9), or null. */
export function normalizeBinding(v) {
  const n = typeof v === "string" && /^\d{1,10}$/.test(v) ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isSafeInteger(n) && n >= 0 && n <= 1e9 ? n : null;
}

export const IDENTITY_STATES = ["VERIFIED", "STALE_BINDING", "UNENROLLED", "LEGACY", "MISMATCH"];

/**
 * The identity of the client using a screen token.
 *   screen: { installId: string|null, binding: number }     — the room's current binding
 *   installId / binding / version                           — what the client sent (normalized; null = missing)
 *   boundElsewhere: true when installId is the verified installation of ANOTHER screen
 * Returns { state, code } — state ∈ IDENTITY_STATES.
 */
export function identityState({ screen, installId, binding = null, version = null, boundElsewhere = false, revoked = false }) {
  const bound = screen && typeof screen.installId === "string" && screen.installId ? screen.installId : null;
  // A room that has EVER had a verified TV (binding version > 0) stays device-only, also after a release or a move:
  // a link-only client never gets the old v205 behaviour back.
  const everEnrolled = Number(screen?.binding) > 0;
  if (!installId) {
    if (version !== null && version >= IDENTITY_MIN_APP) return { state: "MISMATCH", code: "INSTALL_ID_MISSING" };
    if (bound || everEnrolled) return { state: "MISMATCH", code: "LEGACY_CLIENT_ON_ENROLLED_TV" };
    return { state: "LEGACY", code: "NOT_ENROLLED_LEGACY_APP" };
  }
  if (boundElsewhere) return { state: "MISMATCH", code: "WRONG_ROOM" };
  // Released / superseded / rejected by staff: not this room's TV any more (a new staff code enrolls it again).
  if (revoked && bound !== installId) return { state: "MISMATCH", code: "INSTALLATION_REVOKED" };
  // Not enrolled: non-destructive use only in a room that never had a verified TV; a room that had one stays
  // device-only (a new installation there waits for a staff code / approval, like any mismatch).
  if (!bound) return everEnrolled ? { state: "MISMATCH", code: "ENROLLMENT_REQUIRED" } : { state: "UNENROLLED", code: "ENROLLMENT_REQUIRED" };
  if (bound !== installId) return { state: "MISMATCH", code: "OTHER_INSTALLATION" };
  if (binding === null || binding !== Number(screen.binding)) return { state: "STALE_BINDING", code: "BINDING_VERSION_CHANGED" };
  return { state: "VERIFIED", code: "" };
}

/** Destructive operations (the check-out clearing, approved app removals) need a VERIFIED installation. */
export const mayClear = (s) => s?.state === "VERIFIED";
/** A mismatch gets no commands, no policy and changes no screen state; every other state works as before v206. */
export const mayUseScreen = (s) => s?.state !== "MISMATCH";

/**
 * Enrollment with a staff setup code (the code itself is the staff authorisation for THIS room).
 *   screen: { id, installId }  — the room the code belongs to
 *   installId                  — what the TV sent (null: app ≤ 1.20)
 *   boundScreenId              — the screen this installation is verified for now (null: none)
 * Returns { action, code }:
 *   LEGACY   — an old app: the link is handed out as before, nothing is verified;
 *   CONFIRM  — already this room's verified installation (code entered again): nothing changes;
 *   ENROLL   — the room has no verified installation: this one becomes it (binding version + 1);
 *   REASSIGN — the room has none and this installation was verified for another room: it moves here (the other
 *              room is left without a verified TV; its pending clearings wait for staff — nothing is deleted);
 *   PENDING  — the room already has ANOTHER verified installation: ambiguous (reinstall? a second device?) —
 *              recorded for staff approval in PMS → Corali TV; the verified one stays as it is.
 */
export function enrollmentAction({ screen, installId, boundScreenId = null }) {
  if (!installId) return { action: "LEGACY", code: "NOT_ENROLLED_LEGACY_APP" };
  const bound = screen?.installId || null;
  if (bound === installId) return { action: "CONFIRM", code: "" };
  if (bound) return { action: "PENDING", code: "OTHER_INSTALLATION" };
  if (boundScreenId !== null && Number(boundScreenId) !== Number(screen.id)) return { action: "REASSIGN", code: "REASSIGNED" };
  return { action: "ENROLL", code: "" };
}

/** The baseline a TV saved is valid only for the room's current binding (installation, binding version, TV record). */
export function baselineState({ screen, baseline }) {
  const b = baseline && typeof baseline === "object" ? baseline : null;
  if (!b || !b.installId) return "MISSING";
  if (b.installId !== screen?.installId) return "WRONG_INSTALLATION";
  if (b.screenId !== undefined && b.screenId !== null && Number(b.screenId) !== Number(screen?.id)) return "WRONG_ROOM";
  if (b.room !== undefined && b.room !== null && screen?.roomCode !== undefined && String(b.room) !== String(screen.roomCode)) return "WRONG_ROOM";
  if (Number(b.bindingVersion) !== Number(screen?.binding)) return "OUTDATED";
  return "VALID";
}
