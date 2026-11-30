export declare function runActionNotifications(x: { pool: { query: (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }; owner: string; now?: number }): Promise<{ told: number; resolved: number; failed: string[]; capped: string[] }>;
export declare function announcedElsewhere(i: { key: string; level: string }): boolean;
