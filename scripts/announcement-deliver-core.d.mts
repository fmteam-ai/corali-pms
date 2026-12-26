type Pool = { query: (sql: string, params: unknown[]) => Promise<{ rowCount: number | null }> };
type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<Response>;
export declare const DELIVER_PATH: string;
export declare function deliverSignature(secret: string, ts: string, body: string): string;
export declare function runScheduledAnnouncements(x: { pool: Pool; owner: string; secret: string | undefined; origin: string | undefined; fetchImpl?: FetchLike; now?: number }): Promise<{ delivered: number; skipped: number; failed: number } | null>;
