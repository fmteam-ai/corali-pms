type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }> };
type Parts = { checkout?: boolean; card?: boolean };
export declare const CHECKOUT_GRACE_MS: number;
export declare const ASYNC_CHECKOUT_MS: number;
export declare const PENDING_OPERATION_MS: number;
export declare function paymentInProgressSql(x: { owner: string; booking: string; now: string } & Parts): string;
export declare function paymentInProgress(client: Q, owner: string, bookingId: number, now?: number, options?: Parts): Promise<boolean>;
export declare function releaseStaleCheckouts(client: Q, owner: string, bookingId?: number | null, now?: number): Promise<number>;
export declare function overpaymentNotice(x: { amount: number; balanceBefore: number; reference: string }): { titleEl: string; titleEn: string } | null;
