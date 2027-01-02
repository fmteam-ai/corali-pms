type BaseRoom = { code: string; roomType: string; baseCents: number; guestName?: string; displayOrder?: number | null };
export function effectiveRoomBase(rooms: BaseRoom[], type: string, code?: string | null): number;
export function baseSpread(rooms: BaseRoom[], type: string): [number, number] | null;
export function guestNameOf(rooms: BaseRoom[], type: string): string;
