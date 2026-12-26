type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };
type MetaTemplate = { name: string; language: string; status: string };
export declare function syncApprovedTemplateNames(tx: <T>(fn: (c: Q) => Promise<T>) => Promise<T>, owner: string, meta: MetaTemplate[], o?: { complete?: ((stored: unknown) => unknown) | null; fillEmpty?: boolean }): Promise<{ event: string; lang: string; from: string; to: string }[]>;
export declare function listMetaTemplates(o: { access: string; waba: string; api?: string; fetchImpl?: typeof fetch }): Promise<MetaTemplate[]>;
export declare function templateApproved(list: MetaTemplate[], name: string, lang: string): boolean;
