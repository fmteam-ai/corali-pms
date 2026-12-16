type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };
export function vacateRoom(client: Q, ownerId: string, roomId: number, bookingId: number, now: number): Promise<void>;
export function leavesRoom(action: string, beforeStatus: unknown, beforeRoomId: unknown, afterRoomId: unknown): boolean;
export function enqueueMoveOutClearing(client: Q, ownerId: string, bookingId: number, roomId: number, now: number): Promise<void>;
export function requeueEarlierClearing(client: Q, ownerId: string, bookingId: number, roomId: number, now: number, since: number): Promise<void>;
export function otherGuestIn(client: Q, ownerId: string, roomId: number, bookingId: number): Promise<boolean>;
export function clearingPending(client: Q, ownerId: string, roomId: number, now?: number): Promise<boolean>;
export function expireGuestWelcome(client: Q, ownerId: string, roomId: number, bookingId: number, now: number): Promise<void>;
export function rearmGuestWelcome(client: Q, ownerId: string, bookingId: number, now?: number): Promise<void>;
