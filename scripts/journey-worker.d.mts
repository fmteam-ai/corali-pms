type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
/** A pg Pool: `connect` is required for the journey's transactions (welcome send, retry / A/C action, manual confirmation) on a real server (without it — PGlite, one connection — the queries run on the pool itself). */
type Pool = { query: Q; connect?: () => Promise<{ query: Q; release: () => void }> };
export declare function runJourney(x: { pool: Pool; owner: string; now?: number; bookingId?: number | null; step?: string | null; force?: boolean; actor?: string }): Promise<{ counts: Record<string, number>; actions: { bookingId: number; step: string; action: string }[]; bookings: number; confirmed?: boolean }>;
export declare function confirmJourneyStep(x: { pool: Pool; owner: string; actionId: number; userId: number; userName: string; note: string; now?: number }): Promise<void>;
export declare function recordAutomation(pool: Pool, owner: string, name: string, status: "ok" | "failed" | "timeout", error: unknown, ms: number, now?: number): Promise<void>;
export declare const LOCK_COPIES: string;
export declare function welcomeExpiry(checkOut: string, checkOutTime: string, sentAt: number): number;
export declare function checkinFlag(enabled: unknown, events: Record<string, unknown> | null | undefined): boolean;
export declare function preArrivalFlag(enabled: unknown, events: Record<string, unknown> | null | undefined): boolean;
export declare function arrivalAutomationFlag(enabled: unknown, events: Record<string, unknown> | null | undefined): boolean;
export declare const JOURNEY_STEPS: string[];
