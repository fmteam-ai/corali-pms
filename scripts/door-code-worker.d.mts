import type { LockSettings } from "./tuya-lock-core.mjs";
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>; connect: () => Promise<any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Tuya = { host: string; accessId: string; secret: string };
type Base = { pool: Q; owner: string; tuya: Tuya | null; getToken: () => Promise<string>; fetchFn?: typeof fetch; now?: number };
type Seal = (v: string) => string;
export declare function lockSettings(pool: Q, owner: string): Promise<LockSettings>;
export declare function hotelTimes(pool: Q, owner: string, settings: LockSettings): Promise<{ inTime: string; outTime: string }>;
export declare function runDoorCodes(x: Base & { seal: Seal; bookingIds?: number[] | null; by?: string }): Promise<{ issued: number; replaced: number; revoked: number; expired: number; failed: number; waiting: number; error?: string } | null>;
export declare function regenerateForBooking(x: Base & { seal: Seal; bookingId: number; by: string }): Promise<{ ok?: true; error?: string }>;
export declare function createTestCode(x: Base & { seal: Seal; deviceId: string; kind: "now" | "future"; by: string }): Promise<{ ok?: true; error?: string; id?: number; code?: string; mode?: string; from?: number; to?: number; note?: string }>;
export declare function syncLocks(x: Base & { addDeviceId?: string | null }): Promise<{ locks: number; events?: number; error?: string }>;
export declare function importLockLogs(x: Base): Promise<{ imported: number; failed?: number; error?: string }>;
export declare function estimateExits(pool: Q, owner: string, now?: number): Promise<number>;
export declare function attribute(entry: { method: string; unlockId: string; at: number; nick: string }, idents: Array<Record<string, unknown>>, codes: Array<Record<string, unknown>>): { who: string; staffUserId: number | null; bookingId: number | null; codeId: number | null; byTime: boolean };
export declare function doorCodeTitle(lang: string): string;
export declare function doorCodeLine(x: { pool: Q; owner: string; bookingId: number; lang: string; unseal: Seal; now?: number }): Promise<{ text: string; code: string; room: string; from: number; to: number } | null>;
export declare function doorCodeForMessage(x: { pool: Q; owner: string; bookingId: number; lang: string; unseal: Seal; now?: number }): Promise<{ text: string; append: boolean } | null>;
export declare function withDoorCode(body: string, door: { text: string; append: boolean } | null): string;
