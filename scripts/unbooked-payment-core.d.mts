type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }> };
type Row = Record<string, unknown>;
export type UnbookedState = "open" | "refund_pending" | "refunded" | "failed" | "resolved";
export type UnbookedPayment = {
  sessionId: number; guestName: string; email: string | null; phone: string | null; checkIn: string; checkOut: string; roomType: string | null; rooms: number;
  provider: string | null; paymentReference: string | null; amountCents: number; paidAt: number; state: UnbookedState; attempt: number;
  refundId: string | null; refundCents: number | null; lastError: string | null; note: string | null; actor: string | null; resolutionAt: number | null;
};
export type UnbookedRefund = { id: string; amount: number; status?: string | null; currency?: string | null; payment_intent?: string | { id: string } | null; metadata?: Record<string, string> | null; created?: number | null; failure_reason?: string | null };
export declare const UNBOOKED_FLAG_HOURS: number;
export declare const UNBOOKED_CLOSED: string[];
export declare function unbookedRefundKey(x: { ownerId: string; sessionId: number; paymentIntent: string; attempt: number }): string;
export declare function unbookedDisplayState(row: Row | null | undefined): UnbookedState;
export declare function listUnbookedPayments(q: Q, ownerId: string, o?: { limit?: number }): Promise<UnbookedPayment[]>;
export declare function lockUnbooked(c: Q, ownerId: string, where: { sessionId?: number; paymentIntent?: string }): Promise<{ session: Row; resolution: Row | null } | null>;
export declare function saveUnbooked(c: Q, ownerId: string, session: Row, before: Row | null, next: { state: string; attempt: number; refund_id?: string | null; refund_cents?: number | null; last_error?: string | null; note?: string | null }, o: { actor: string; userId?: number | null; action: string; now: number }): Promise<Row>;
export declare function applyUnbookedRefunds(c: Q, ownerId: string, paymentIntent: string, refunds: UnbookedRefund[], o?: { actor?: string; now?: number }): Promise<{ matched: false } | { matched: true; sessionId: number; before: string; state: string; changed: boolean; failed: string | null }>;
export declare function openUnbookedPayments(q: Q, ownerId: string): Promise<Row[]>;
