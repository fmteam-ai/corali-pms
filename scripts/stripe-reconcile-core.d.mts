type Pool = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }> };
export type StripeIssue = { kind: string; level: "fail" | "warn" | "info"; reference: string; amountCents: number; providerRef: string; detail: string };
export declare function listStripePayments(x: { secretKey: string; fromMs: number; toMs: number; fetchImpl?: typeof fetch; pages?: number }): Promise<{ intents: Record<string, unknown>[]; complete: boolean }>;
export declare function stripeReconcile(x: { pool: Pool; owner: string; secretKey: string; fromMs: number; toMs?: number; fetchImpl?: typeof fetch; now?: number; paidNoRoomHours?: number }): Promise<{ fromMs: number; toMs: number; complete: boolean; totals: { stripeCents: number; intents: number; recorded: number; underReview: number; paidNoRoom: number }; issues: StripeIssue[] }>;
export declare function reviewUnbookedPayments(x: { pool: Pool; owner: string; secretKey: string; fetchImpl?: typeof fetch; now?: number; hours?: number; issues?: StripeIssue[] }): Promise<number>;
export declare function saveReconciliation(pool: Pool, owner: string, kind: string, x: { ranAt?: number; fromMs?: number; toMs?: number; issues?: object[]; totals?: object; error?: string }): Promise<string>;
export declare const PMS_ONLY_CONCURRENCY: number;
export declare const PMS_ONLY_DELAY_MS: number;
