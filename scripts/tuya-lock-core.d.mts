type Creds = { accessId: string; secret: string };
export type LockSettings = { enabled: boolean; leadDays: number; includeInEmail: boolean; showInPortal: boolean; onlineDigits: number; checkInTime: string; checkOutTime: string; logs: boolean };
export type LockState = { locked: boolean | null; lockedAt: number | null; doorClosed: boolean | null; doorAt: number | null; deadbolt: boolean | null; normallyOpen: boolean | null; reports: { lock: boolean; door: boolean } };
export type LogEntry = { key: string; at: number; code: string; method: string; unlockId: string; nick: string };
type Req = { method: string; path: string };
export declare const LOCK_CATEGORIES: string[];
export declare function isLockCategory(c: unknown): boolean;
export declare function looksLikeLock(d: unknown): boolean;
export declare const LOCK_API: {
  devices(lastRowKey?: string): Req; device(id: string): Req; ticket(id: string): Req; tempPassword(id: string): Req;
  tempPasswords(id: string): Req; deleteTempPassword(id: string, pid: string): Req; offlineV11(id: string): Req; offlineV10(id: string): Req; openLogs(id: string, fromMs: number, toMs: number, page?: number): Req;
};
export declare function lockCall(fetchFn: typeof fetch, host: string, creds: Creds, token: string, req: Req, payload?: unknown): Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export declare function parseTempPasswords(result: unknown): Array<{ id: string; name: string; from: number | null; to: number | null }> | null;
export declare function batteryFrom(status: unknown): { percent: number | null; state: string | null };
export declare function lockFromDevice(d: unknown): { deviceId: string; name: string; category: string; online: boolean; battery: number | null; batteryState: string | null; dpCodes: string[]; status: unknown[] };
export declare function zonedMs(date: string, time: string, tz?: string): number;
export declare function normalizeLockSettings(raw: unknown): LockSettings;
export declare function stayWindow(checkIn: string, checkOut: string, inTime: string, outTime: string): { from: number; to: number };
export declare function offlineWindow(fromMs: number, toMs: number): { from: number; to: number };
export declare function newPin(digits?: number): string;
export declare function decryptTicketKey(ticketKeyHex: string, accessSecret: string): string;
export declare function encryptLockPassword(password: string, plainKey: string): string;
export declare function methodOf(code: unknown): string | null;
export declare function familyOf(method: string | null): string;
export declare function parseOpenLogs(result: unknown): LogEntry[];
export declare function lockStateFrom(status: unknown): LockState;
export declare function stateEvents(prev: Partial<LockState> | null, next: LockState, readAt: number): Array<{ kind: string; at: number; approx: boolean }>;
export declare function doorCodePlan(x: { bookings: Array<Record<string, unknown>>; codes: Array<Record<string, unknown>>; locks: Array<Record<string, unknown>>; settings: unknown; today: string; now: number; inTime: string; outTime: string; manualRetry?: number[] }): {
  create: Array<{ booking: Record<string, unknown>; lock: Record<string, unknown>; window: { from: number; to: number }; stayKey: string; manual?: boolean }>;
  replace: Array<{ code: Record<string, unknown>; booking: Record<string, unknown>; lock: Record<string, unknown>; window: { from: number; to: number }; stayKey: string; manual: boolean }>;
  revoke: Array<{ code: Record<string, unknown>; reason: string }>;
  expire: Array<{ code: Record<string, unknown> }>;
  keep: Array<{ code: Record<string, unknown>; booking: Record<string, unknown>; stayKey: string; covered: boolean }>;
};
