export declare const MIN_CELL: number;
export declare const analysisQueries: Record<string, string>;
export declare function minimiseMonthly(rows: Record<string, unknown>[]): Record<string, unknown>[];
type Client = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>; release?: () => void };
export declare function runCommercialAnalysis(x: { connect: () => Promise<Client>; owner: string; from?: string; to?: string; now?: number }): Promise<{ generatedAt: string; period: { from: string; to: string }; readOnly: true; minCell: number; results: Record<string, unknown>; unknown: Record<string, string> }>;
