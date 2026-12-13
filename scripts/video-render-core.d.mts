type Pool = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }> };
type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
export declare const VIDEO_LEASE_MS: number;
export declare const VIDEO_MAX_ATTEMPTS: number;
export declare const DEFAULT_RENDER_DAILY_MAX: number;
export declare function sourceVersions(pool: Pool, owner: string, ids: number[]): Promise<{ id: number; version: number; sha256: string }[]>;
export declare function enqueueRender(pool: Pool, x: { owner: string; recipeId: number; recipeHash: string; recipe: unknown; sources: unknown; kind: "preview" | "final"; requestedBy: number; now?: number }): Promise<Record<string, unknown>>;
export declare function rendersToday(pool: Pool, owner: string, now?: number): Promise<number>;
export declare function renderBlocked(pool: Pool, owner: string, o?: { now?: number; dailyMax?: number }): Promise<string | null>;
export declare function claimRenderJob(pool: Pool, x: { owner: string; workerId: string; now?: number; leaseMs?: number }): Promise<Record<string, unknown> | null>;
export declare function reportProgress(pool: Pool, x: { owner: string; id: number; workerId: string; progress: number; now?: number; leaseMs?: number }): Promise<boolean>;
export declare function failRenderJob(pool: Pool, x: { owner: string; id: number; workerId: string; error: string; retry?: boolean; now?: number }): Promise<string | null>;
export declare function checkSources(pool: Pool, owner: string, job: Record<string, unknown>, now?: number): Promise<string | null>;
export declare function completePreview(pool: Pool, x: { owner: string; id: number; workerId: string; outputPath: string; durationMs: number; now?: number }): Promise<boolean>;
export declare function completeFinal(pool: Pool, tx: <T>(work: (q: QueryFn) => Promise<T>) => Promise<T>, x: { owner: string; job: Record<string, unknown>; workerId: string; file: { storagePath: string; bytes: number; sha256: string; posterBase64?: string | null; probe?: unknown; durationMs: number; width: number; height: number }; now?: number }): Promise<number>;
export declare function processNextJob(x: {
  pool: Pool; tx: <T>(work: (q: QueryFn) => Promise<T>) => Promise<T>; owner: string; bins: { ffmpeg: string; ffprobe: string }; mediaRoot: string; fontFile: string; brand?: unknown;
  workerId?: string; now?: () => number; dailyMax?: number; minFreeMb?: number; timeoutMs?: number; wrap?: (segs: { start: number; end: number; text: string }[], o: { maxChars: number; maxLines: number }) => { start: number; end: number; text: string }[];
}): Promise<{ status: string; reason?: string; id?: number; error?: string; kind?: string; assetId?: number }>;
