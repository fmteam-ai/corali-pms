import type { ActionInput } from "./action-center-core.mjs";
export declare function loadActionRows(query: (sql: string, values: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>, ownerId: string, now?: number): Promise<{ input: ActionInput; failed: string[]; capped: string[] }>;
