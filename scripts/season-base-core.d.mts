type BaseRoom = { code: string; roomType: string; baseCents: number; guestName?: string; displayOrder?: number | null };
type TypePrices = Record<string, number | null> | null | undefined;
export function effectiveRoomBase(rooms: BaseRoom[], type: string, code?: string | null, typePrices?: TypePrices): number;
export function baseSpread(rooms: BaseRoom[], type: string, typePrices?: TypePrices): [number, number] | null;
export function guestNameOf(rooms: BaseRoom[], type: string): string;
