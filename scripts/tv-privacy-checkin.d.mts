type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };
export type CheckinRisk = { kind: "unproven" | "not_protected"; code: string; detail: string };
export declare function checkinRule(client: Q, owner: string): Promise<"off" | "warn" | "block">;
export declare function checkinPrivacy(client: Q, owner: string, roomId: number, guestBookingId?: number | null): Promise<{ rule: "off" | "warn" | "block"; risk: CheckinRisk | null }>;
export declare function privacyRisks(pool: Q, owner: string): Promise<(CheckinRisk & { roomId: number; roomCode: string; nextIn: number | null; jobId: number | null; bookingId: number })[]>;
export declare const MOVE_OUTS: string;
