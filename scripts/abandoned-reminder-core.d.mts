type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }> };
type Lang = "el" | "en" | "fr" | "de" | "it" | "es";
export declare const ABANDONED_TEXT: Record<Lang, Record<"subject" | "title" | "held" | "again" | "button" | "total" | "payNow" | "subjectHeld", string>>;
export declare const ABANDONED_STATUSES: string[];
export declare function athensTime(ms: number): string;
export declare function rebookUrl(origin: string, s: Record<string, unknown>, lang: string): string;
export declare function abandonedSkipReason(pool: Q, owner: string, s: Record<string, unknown>, now: number): Promise<string | null>;
export type CheckoutPage = { status?: string | null; payment_status?: string | null; url?: string | null; expires_at?: number | null } | null;
export declare function runAbandonedReminders(o: { pool: Q; owner: string; now?: number; readCheckout?: (id: string) => Promise<CheckoutPage>; sendEmail: (to: string, subject: string, text: string, html: string) => Promise<unknown>; bookingOrigin?: string; brand?: unknown; logoUrl?: string; log?: Pick<Console, "error"> }): Promise<{ sent: number; skipped: number; failed: number; retry: number }>;
