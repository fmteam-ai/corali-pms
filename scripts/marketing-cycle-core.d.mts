export type CycleJob = "ads" | "weekly";
export declare const CYCLE_JOBS: readonly CycleJob[];
export declare const CYCLE_TS_HEADER: string;
export declare const CYCLE_SIG_HEADER: string;
export declare const CYCLE_MAX_SKEW_MS: number;
export declare const CYCLE_PATH: string;
export declare const CYCLE_OWNERS_SQL: string;
export declare function cycleSignature(key: string, ts: string, body: string): string;
export declare function validCycleSignature(key: string, ts: string | null | undefined, body: string, sig: string | null | undefined, now?: number): boolean;
export declare function parseCycleBody(body: string): { job: CycleJob; owner: string } | null;
export declare function cycleOwners(rows: { owner_id?: unknown }[], defaultOwner: string): string[];
export type CycleResult = { owner: string; ok: true; result: unknown } | { owner: string; ok: false; error: string };
export declare function runMarketingCycle(x: {
  fetchImpl: typeof fetch; origin: string; key: string; owners: string[]; job: CycleJob; now?: () => number; timeoutMs?: number; edgeHeaders?: Record<string, string>;
}): Promise<{ job: CycleJob; results: CycleResult[]; failed: number }>;
