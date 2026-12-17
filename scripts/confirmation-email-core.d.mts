export type ConfirmationFacts = { reference?: string; fullName?: string; checkIn?: string; checkOut?: string; adults?: number; children?: number; roomTypes?: string[]; paymentMode?: "paid" | "authorized" | "card_saved" | "checking"; paidCents?: number; totalCents?: number; balanceCents?: number; heldCents?: number };
export type ConfirmationTextKey = "thanksTitle" | "thanksName" | "thanksBody" | "bookingNo" | "stay" | "nights" | "guests" | "adults" | "children" | "paid" | "total" | "balance" | "manage" | "website" | "seeYou" | "emailNote" | "heldOnCard" | "heldNote" | "cardGuarantee" | "nothingCharged" | "paymentChecking" | "room";
export declare const CONFIRMATION_TEXT: Record<"el" | "en" | "fr" | "de" | "it" | "es", Record<ConfirmationTextKey, string>>;
export declare function firstNameOf(fullName: unknown): string;
export declare function roomLabel(names: unknown): string;
export declare function confirmationRows(f: ConfirmationFacts, lang: string): { key: string; label: string; value: string; small?: string; wide?: boolean; green?: boolean }[];
export declare function renderConfirmationEmail(x: { subject?: string; lang?: string; brand: unknown; logoUrl?: string; facts?: ConfirmationFacts; manageUrl?: string; notes?: { text: string; href?: string }[] }): string;
export declare function loadConfirmationFacts(q: (text: string, values: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>, ownerId: string, b: { id: unknown; reference?: unknown; guest_name?: unknown; check_in?: unknown; check_out?: unknown }, lang: string): Promise<ConfirmationFacts | null>;
