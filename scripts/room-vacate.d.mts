export function vacateRoom(client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, ownerId: string, roomId: number, bookingId: number, now: number): Promise<void>;
export function leavesRoom(action: string, beforeStatus: unknown, beforeRoomId: unknown, afterRoomId: unknown): boolean;
