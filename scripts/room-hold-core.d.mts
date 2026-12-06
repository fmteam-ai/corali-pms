type Client = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };
export declare function lockRooms(client: Client, roomIds: number[]): Promise<void>;
export declare function roomBooked(client: Client, ownerId: string, roomId: number, checkIn: string, checkOut: string, exceptBookingId?: number): Promise<boolean>;
export declare function roomHeld(client: Client, ownerId: string, roomId: number, checkIn: string, checkOut: string, now: number, exceptSessionId?: number): Promise<boolean>;
export declare function assertRoomsFreeForHold(client: Client, ownerId: string, roomIds: number[], checkIn: string, checkOut: string, now: number): Promise<void>;
export declare function otaRoomFree(client: Client, ownerId: string, roomId: number, checkIn: string, checkOut: string, exceptBookingId?: number): Promise<boolean>;
export declare function assignOtaRoom(client: Client, ownerId: string, roomType: string, checkIn: string, checkOut: string, exceptBookingId: number | undefined, now: number, orderSql?: string): Promise<number | null>;
export declare function assertRoomsFree(client: Client, ownerId: string, roomIds: number[], checkIn: string, checkOut: string, opts: { now: number; exceptBookingId?: number; exceptSessionId?: number }): Promise<void>;
