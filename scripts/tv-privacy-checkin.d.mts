type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };
export declare function checkinPrivacy(client: Q, owner: string, roomId: number): Promise<{ rule: "off" | "warn" | "block"; risk: { code: string; detail: string } | null }>;
export declare function privacyRisks(pool: Q, owner: string, now?: number): Promise<{ jobId: number; roomId: number; code: string; nextIn: number; verdict: { state: string; code: string; detail: string } }[]>;
