export function vacateRoom(client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, ownerId: string, roomId: number, bookingId: number, now: number): Promise<void>;
export function leavesRoom(action: string, beforeStatus: unknown, beforeRoomId: unknown, afterRoomId: unknown): boolean;
export function enqueueMoveOutClearing(client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, ownerId: string, bookingId: number, roomId: number, now: number): Promise<void>;
export function requeueEarlierClearing(client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, ownerId: string, bookingId: number, roomId: number, now: number, since: number): Promise<void>;
export function otherGuestIn(client: { query: (sql: string, params?: unknown[]) => Promise<{ rowCount: number | null }> }, ownerId: string, roomId: number, bookingId: number): Promise<boolean>;
