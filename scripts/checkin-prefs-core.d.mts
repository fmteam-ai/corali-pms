export type CheckinPrefsLang = "el" | "en" | "fr" | "de" | "it" | "es";
export type CustomFieldType = "text" | "checkbox" | "select";
export type ElEn = { el?: string; en?: string };
export type BuiltinFieldId = "pillow" | "bed" | "floor" | "extraPillows" | "extraBlankets" | "babyCot" | "dietary" | "allergies" | "drink" | "occasion";
export type BuiltinFieldConfig = { id: BuiltinFieldId; builtin: true; enabled: boolean; label?: ElEn; options?: { id: string; label?: ElEn; enabled?: false }[] };
export type CustomFieldConfig = { id: string; builtin: false; type: CustomFieldType; enabled: boolean; label: { el: string; en: string }; options?: { id: string; label: { el: string; en: string } }[]; room?: true };
export type CheckinPrefsFieldConfig = BuiltinFieldConfig | CustomFieldConfig;
export type CheckinPrefsConfig = { enabled: boolean; fields: CheckinPrefsFieldConfig[] };
export type CustomAnswer = { type: CustomFieldType; label: ElEn; value: string | true; option?: ElEn; room?: true };
export type ResolvedPrefsField = { id: string; builtin: boolean; type: CustomFieldType; label: string; options?: { id: string; label: string }[]; max?: number };
export type ResolvedPrefsForm = { enabled: boolean; title: string; hint: string; any: string; fields: ResolvedPrefsField[] };

export declare const CHECKIN_PREFS_LANGS: readonly CheckinPrefsLang[];
export declare const CUSTOM_TYPES: readonly CustomFieldType[];
export declare const LIMITS: Readonly<{ customFields: number; label: number; options: number; option: number; answer: number }>;
export declare const BUILTIN_FIELDS: readonly Readonly<{ id: BuiltinFieldId; type: CustomFieldType; options?: readonly string[]; max?: number }>[];
export declare function defaultCheckinPrefsConfig(): CheckinPrefsConfig;
export declare function normalizeCheckinPrefsConfig(raw: unknown): CheckinPrefsConfig;
export declare function validateCheckinPrefsConfig(raw: unknown): { ok: true; config: CheckinPrefsConfig } | { ok: false; errors: { code: string; index?: number; max?: number }[] };
export declare function resolveCheckinPrefsForm(config: unknown, lang: string, texts: Record<string, Record<string, string>>): ResolvedPrefsForm;
export declare function checkinPrefsFromSubmission(config: unknown, input: unknown): {
  prefs: { pillow: string; bed: string; floor: string; extraPillows: boolean; extraBlankets: boolean; babyCot: boolean; drink: string; occasion: string; custom: Record<string, CustomAnswer> };
  dietary: string;
  allergies: string;
};
export declare function normalizeCustomAnswer(raw: unknown): CustomAnswer | null;
export declare function normalizeCustomAnswers(raw: unknown): Record<string, CustomAnswer>;
export declare function customAnswerLine(a: CustomAnswer, lang: "el" | "en"): string;
