export type BookingAccessLang = "el" | "en" | "fr" | "de" | "it" | "es";
export type AccessTextKey = "title" | "text" | "checkbox";
export type ElEn = { el?: string; en?: string };
export type BookingAccessConfig = { enabled: boolean; required: boolean; title: ElEn; text: ElEn; checkbox: ElEn };
export type AccessTexts = { title: string; text: string; checkbox: string };
export type BuiltinAccessTexts = Partial<Record<BookingAccessLang, AccessTexts>>;
export type ResolvedBookingAccess = { lang: BookingAccessLang; enabled: boolean; required: boolean; title: string; text: string; checkbox: string };

export declare const BOOKING_ACCESS_LANGS: readonly BookingAccessLang[];
export declare const ACCESS_TEXT_KEYS: readonly AccessTextKey[];
export declare const LIMITS: Readonly<{ title: number; text: number; checkbox: number }>;
export declare function defaultBookingAccessConfig(): BookingAccessConfig;
export declare function normalizeBookingAccessConfig(raw: unknown, builtin?: BuiltinAccessTexts): BookingAccessConfig;
export declare function validateBookingAccessConfig(raw: unknown, builtin?: BuiltinAccessTexts):
  | { ok: true; config: BookingAccessConfig }
  | { ok: false; errors: { code: string; field: string; lang?: string; max?: number }[] };
export declare function accessRequired(config: unknown): boolean;
export declare function resolveBookingAccess(config: unknown, lang: string, builtin: BuiltinAccessTexts): ResolvedBookingAccess;
