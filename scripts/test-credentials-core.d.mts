export function decryptField(value: string, secret: string): string;
export function credentialVerdict(rows: { provider_key: string; active: number | boolean; settings?: Record<string, unknown>; secrets: Record<string, string> | null }[], env?: { CHANNEX_BASE_URL?: string }): { ok: boolean; lines: string[]; problems: string[] };
