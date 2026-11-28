export type PrivacyVerdict = { state: "done" | "pending" | "failed" | "na"; code: string; detail: string };
export type PrivacyJobFacts = { status: string; checks?: unknown; readyAt?: number | string | null; staffCheckedAt?: number | string | null; error?: string | null };
export declare function readyEvidenceGaps(checks: unknown): string[];
export declare function privacyJobVerdict(job: PrivacyJobFacts | null | undefined): PrivacyVerdict;
export declare function tvPrivacyStep(x: { hasTv: boolean; protectedRoom: boolean; job: PrivacyJobFacts | null; age: number }): PrivacyVerdict;
export declare function checkinPrivacyRisk(x: { hasTv: boolean; lastJob: PrivacyJobFacts | null }): { code: string; detail: string } | null;
export declare const TV_PRIVACY_CHECKIN_RULES: readonly string[];
export declare function normalizeCheckinRule(v: unknown): "off" | "warn" | "block";
