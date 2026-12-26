type Client = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };
export declare function lockRooms(client: Client, roomIds: number[]): Promise<void>;
export declare function roomBooked(client: Client, ownerId: string, roomId: number, checkIn: string, checkOut: string, exceptBookingId?: number): Promise<boolean>;
export declare function roomHeld(client: Client, ownerId: string, roomId: number, checkIn: string, checkOut: string, now: number, exceptSessionId?: number): Promise<boolean>;
export declare function assertRoomsFreeForHold(client: Client, ownerId: string, roomIds: number[], checkIn: string, checkOut: string, now: number): Promise<void>;
export declare function otaRoomFree(client: Client, ownerId: string, roomId: number, checkIn: string, checkOut: string, exceptBookingId?: number): Promise<boolean>;
export declare function assignOtaRoom(client: Client, ownerId: string, roomType: string, checkIn: string, checkOut: string, exceptBookingId: number | undefined, now: number, orderSql?: string): Promise<number | null>;
export declare function assertRoomsFree(client: Client, ownerId: string, roomIds: number[], checkIn: string, checkOut: string, opts: { now: number; exceptBookingId?: number; exceptSessionId?: number }): Promise<void>;
// booking history writes
export declare const HISTORY_SNAPSHOT_FIELDS: string[];
export declare function historySnapshot(row: unknown): Record<string, unknown>;
export declare function recordBookingHistory(client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, x: { ownerId: string; bookingId: number | string; actor: string; action: string; before?: object | null; after?: object | null; now?: number; extra?: Record<string, unknown> }): Promise<boolean>;
