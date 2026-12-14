export const permissionKeys = [
  "dashboard.read",
  "dashboard.write",
  "reservations.read",
  "reservations.write",
  "reservations.create",
  "reservations.edit",
  "reservations.delete",
  "folios.read",
  "folios.write",
  "rooms.read",
  "rooms.write",
  "rooms.create",
  "rooms.edit",
  "rooms.delete",
  "housekeeping.read",
  "housekeeping.write",
  // v185: approve a cleaned room when no second person is set for it (owner / admin by default).
  "housekeeping.inspect",
  "maintenance.resolve",
  "pricing.read",
  "pricing.write",
  "pricing.create",
  "pricing.edit",
  "pricing.delete",
  "reports.read",
  "reports.financial",
  "integrations.read",
  "integrations.write",
  "users.manage",
  "audit.read",
  // Corali Staff phone app (/staff): messages, own shifts; other sections still need their own permissions.
  "staff.app",
  // Social Manager 2027 (docs/social-manager/IMPLEMENTATION-PLAN.md §2). Approval and spend are the owner's alone:
  // whoever prepares (marketing.draft) can never approve their own work.
  "marketing.draft",
  "marketing.approve",
  "marketing.spend",
  "marketing.inbox",
  "marketing.analytics",
  "marketing.killswitch",
] as const;

export type Permission = (typeof permissionKeys)[number];
export type Role = "owner" | "admin" | "reception" | "housekeeping" | "readonly" | "staff";

/** Staff roles from the specification: Owner, Manager (stored as "admin"), Reception, Housekeeping, Read-only. */
export const roleOrder: Role[] = ["owner", "admin", "reception", "housekeeping", "readonly", "staff"];

/**
 * Owner-only permissions (plan §2): approve marketing content / rules and activate spend — «όποιος ετοιμάζει δεν εγκρίνει».
 * Every other owner-only action (TV factory menu / privacy, AI caps, …) checks `role === "owner"` directly, so no
 * permission override can reach it. These two are the only permission keys the owner holds and the admin does not.
 * There is no delegation: only the owner holds them, whatever overrides say (see can()), and only the owner may grant them.
 */
const ownerOnly = new Set<Permission>(["marketing.approve", "marketing.spend"]);
export const ownerOnlyPermissions: ReadonlySet<Permission> = ownerOnly;

const rolePermissions: Record<Role, ReadonlySet<Permission>> = {
  // Unrestricted.
  owner: new Set(permissionKeys),
  // Manager: full operational, financial, reporting and integration access; prepares marketing but does not approve or spend.
  admin: new Set(permissionKeys.filter((key) => !ownerOnly.has(key))),
  // Reception: reservations, front desk, guest CRM, basic billing and a view of housekeeping, rooms and rates.
  reception: new Set<Permission>([
    "dashboard.read", "dashboard.write",
    "reservations.read", "reservations.write", "reservations.create", "reservations.edit", "reservations.delete",
    "folios.read", "folios.write",
    "rooms.read", "housekeeping.read", "pricing.read",
    "maintenance.resolve", "staff.app", "marketing.inbox",
  ]),
  // Housekeeping: mobile room status, checklists and damage reports.
  housekeeping: new Set<Permission>(["dashboard.read", "rooms.read", "housekeeping.read", "housekeeping.write", "maintenance.resolve", "staff.app"]),
  // Read-only: occupancy, calendars and non-financial reporting.
  readonly: new Set<Permission>(["dashboard.read", "reservations.read", "rooms.read", "housekeeping.read", "pricing.read", "reports.read", "staff.app", "marketing.analytics"]),
  // Staff (bar, kitchen, maintenance, …): only the Corali Staff phone app; specialties and permission overrides add more.
  staff: new Set<Permission>(["staff.app"]),
};

/** Parent permission consulted when a granular permission has no explicit override (keeps legacy ".write" overrides working). */
function parentOf(permission: Permission): Permission | null {
  const match = /^(reservations|rooms|pricing)\.(create|edit|delete)$/.exec(permission);
  return match ? (`${match[1]}.write` as Permission) : null;
}

export function can(role: Role, permission: Permission, overrides: Partial<Record<Permission, boolean>> = {}): boolean {
  // Defence in depth: a stored override (granted before the grant check existed, or written straight into the DB) never
  // gives an owner-only permission to anyone but the owner.
  if (ownerOnly.has(permission) && role !== "owner") return false;
  if (overrides[permission] !== undefined) return overrides[permission] === true;
  const parent = parentOf(permission);
  if (parent && overrides[parent] !== undefined) return overrides[parent] === true;
  return rolePermissions[role].has(permission);
}

/** Everything a role + overrides effectively holds. */
export function effectivePermissions(role: Role, overrides: Partial<Record<Permission, boolean>> = {}): Set<Permission> {
  return new Set(permissionKeys.filter((key) => can(role, key, overrides)));
}

type Holder = { role: Role; permissions: Partial<Record<Permission, boolean>> };
/**
 * Permissions a user-management change would newly give the target that the actor may not grant (empty = allowed).
 * Rules: nobody grants a permission they do not hold themselves; owner-only permissions only the owner grants.
 * Only what the target GAINS counts (before → after), so editing a user who already holds something the actor lacks
 * (granted by the owner) is not blocked, and revoking is always allowed. `before` is null for a new user.
 */
export function forbiddenGrants(actor: Holder, before: Holder | null, after: Holder): Permission[] {
  const had = before ? effectivePermissions(before.role, before.permissions) : new Set<Permission>();
  const holds = effectivePermissions(actor.role, actor.permissions);
  const mayGrant = (key: Permission) => holds.has(key) && (!ownerOnly.has(key) || actor.role === "owner");
  // Gained effectively (role change, override, parent ".write" override) …
  const gained = [...effectivePermissions(after.role, after.permissions)].filter((key) => !had.has(key));
  // … or a newly stored "true" override, even one can() would ignore today (an owner-only key on a non-owner).
  const stored = permissionKeys.filter((key) => after.permissions[key] === true && before?.permissions[key] !== true);
  return [...new Set([...gained, ...stored])].filter((key) => !mayGrant(key));
}

/**
 * Review 2, finding 1: may the actor take over the target's account? True when the target can do something the actor
 * cannot (its effective permissions are not a subset of the actor's). Then a delegated user manager must not reset the
 * target's password, deactivate it or change its role — otherwise they would sign in as a more powerful user. The owner
 * holds everything (never exceeded); equal admin peers, or an actor whose permissions are a superset, stay allowed.
 */
export function targetExceedsActor(actor: Holder, target: Holder): boolean {
  if (actor.role === "owner") return false;
  const holds = effectivePermissions(actor.role, actor.permissions);
  return [...effectivePermissions(target.role, target.permissions)].some((key) => !holds.has(key));
}

export function roleDefault(role: Role, permission: Permission): boolean {
  return rolePermissions[role].has(permission);
}

export function parsePermissions(value: string): Partial<Record<Permission, boolean>> {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    return Object.fromEntries(permissionKeys.filter((key) => typeof parsed[key] === "boolean").map((key) => [key, parsed[key]]));
  } catch {
    return {};
  }
}

/** Module × action matrix shown in the user editor. Empty cells have no corresponding permission. */
export const permissionColumns = ["view", "create", "edit", "delete", "approve", "financials", "reports", "settings"] as const;
export type PermissionColumn = (typeof permissionColumns)[number];
export const permissionMatrix: { module: string; cells: Partial<Record<PermissionColumn, Permission>> }[] = [
  { module: "dashboard", cells: { view: "dashboard.read", edit: "dashboard.write" } },
  { module: "reservations", cells: { view: "reservations.read", create: "reservations.create", edit: "reservations.edit", delete: "reservations.delete", financials: "folios.read" } },
  { module: "guests", cells: { view: "reservations.read", edit: "reservations.write" } },
  { module: "folio", cells: { view: "folios.read", edit: "folios.write", financials: "folios.write" } },
  { module: "rooms", cells: { view: "rooms.read", create: "rooms.create", edit: "rooms.edit", delete: "rooms.delete" } },
  { module: "housekeeping", cells: { view: "housekeeping.read", edit: "housekeeping.write", approve: "housekeeping.inspect" } },
  { module: "maintenance", cells: { view: "housekeeping.read", edit: "maintenance.resolve" } },
  { module: "pricing", cells: { view: "pricing.read", create: "pricing.create", edit: "pricing.edit", delete: "pricing.delete", settings: "pricing.write" } },
  { module: "reports", cells: { reports: "reports.read", financials: "reports.financial" } },
  { module: "integrations", cells: { view: "integrations.read", settings: "integrations.write" } },
  { module: "users", cells: { settings: "users.manage", view: "audit.read" } },
  { module: "marketing", cells: { view: "marketing.analytics", create: "marketing.draft", approve: "marketing.approve", financials: "marketing.spend", settings: "marketing.killswitch" } },
  { module: "marketingInbox", cells: { edit: "marketing.inbox" } },
];
