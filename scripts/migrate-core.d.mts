export declare const MIGRATION_LOCK: number;
export declare const ONE_TIME_INIT: string[];
export declare const LOCK_TIMEOUT: string;
export declare const STATEMENT_TIMEOUT: string;
export declare function migrate(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> },
  o: { schema: string; ownerId: string; version: string; packageSha?: string; now?: number; failAt?: "early" | "middle" | "final" | null },
): Promise<{ run: number; recorded: boolean }>;
