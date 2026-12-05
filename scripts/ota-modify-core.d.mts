type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }> };
export type Night = { stay_date: string; amount_cents: number };
export declare function stayDates(checkIn: string, checkOut: string): string[];
export declare function revisionNights(room: { totalCents: number; nights?: Record<string, number> | null }, checkIn: string, checkOut: string): Night[];
export declare function folioTotals(nights: { amount_cents: number | string }[], entries: { entry_type: string; amount_cents: number | string }[]): { accommodation: number; charges: number; balance: number };
export declare function applyOtaStayChange(client: Q, input: { owner: string; booking: Record<string, unknown>; room: { totalCents: number; nights?: Record<string, number> | null }; rev: { revisionId: string; channel: string; paymentCollect: string; guestName: string; guestEmail: string | null; guestPhone: string; notes: string }; stay: { roomId: unknown; checkIn: string; checkOut: string; adults: number; children: number; roomType: string | null }; now?: number }): Promise<{ ledger: boolean; after: Record<string, unknown> }>;
