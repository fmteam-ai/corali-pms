type Pool = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }> };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Send = (channel: string, post: any, ctx: { keepAlive: () => Promise<void> }) => Promise<{ id?: string | null }>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reconcile = (channel: string, post: any, since: number) => Promise<string | null>;
export declare const SOCIAL_LEASE_MS: number;
export declare const SOCIAL_MAX_ATTEMPTS: number;
export declare const SOCIAL_RATE_PER_HOUR: number;
export declare class GraphError extends Error { kind: "rejected" | "uncertain"; constructor(message: string, kind: "rejected" | "uncertain"); }
export declare function graphCall(x: { fetchImpl?: typeof fetch; version: string; path: string; token: string; params: Record<string, string>; timeoutMs?: number }): Promise<Record<string, unknown>>;
export declare function retryStatus(post: { content_item_id?: unknown } | null | undefined): "approved" | "scheduled";
export declare function recoverExpired(x: { pool: Pool; owner: string; now?: number }): Promise<number>;
export declare function claimDue(x: { pool: Pool; owner: string; workerId: string; now?: number; leaseMs?: number; limit?: number; allowS5?: boolean }): Promise<Record<string, unknown>[]>;
export declare function assetUsableRow(a: Record<string, unknown> | null | undefined, now: number): boolean;
export declare function blockUnsendable(x: { pool: Pool; owner: string; now?: number }): Promise<{ assetBlocked: number[]; expired: number[]; killed: number[] }>;
export declare function sendsLastHour(x: { pool: Pool; owner: string; accountKey: string; now?: number }): Promise<number>;
export declare function matchRecentPost(recent: { id: string; text: string; at: number }[], caption: string, since: number): string | null;
export declare function assetMediaToken(key: string, owner: string, assetId: number, expiresAt: number): string;
export declare function validAssetMediaToken(key: string, owner: string, assetId: number, expiresAt: number, token: string, now?: number): boolean;
export declare function s5Gate(post: Record<string, unknown>, channel: string, settings: Record<string, unknown> | null | undefined, env?: Record<string, string | undefined>): { ok: true } | { ok: false; code: "ACCOUNT_MISMATCH" | "NOT_TEST_ACCOUNT" };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export declare const ITEM_STATUS_OF_POST: Readonly<Record<string, "published" | "failed" | "uncertain">>;
export declare function reportToItem(pool: Pool, owner: string, post: { content_item_id?: unknown } | null | undefined, postStatus: string, now?: number): Promise<boolean>;
export declare function publishPost(x: { pool: Pool; owner: string; post: any; send: Send; workerId: string; now?: () => number; leaseMs?: number; reconcile?: Reconcile | null; ratePerHour?: number; keepAlive?: (() => Promise<void>) | null }): Promise<string>;
export declare function publishDue(x: { pool: Pool; owner: string; send: Send; workerId?: string; now?: () => number; leaseMs?: number; reconcile?: Reconcile | null; allowS5?: boolean; ratePerHour?: number }): Promise<{ workerId: string; claimed: number; results: { id: number; status: string }[]; blocked: { assetBlocked: number[]; expired: number[]; killed: number[] } }>;
export declare function resolveUncertain(x: { pool: Pool; owner: string; id: number; channel: string; outcome: "published" | "not_published"; externalId?: string | null; by: string; now?: number }): Promise<{ ok: boolean; error?: string; status?: string }>;
export declare function s5Route(post: Record<string, unknown> | null | undefined, channel: string, isVideo: boolean): "fb_photo_story" | "fb_video_story" | "fb_reel" | "fb_video" | "ig_reel" | "ig_story_video" | "ig_story_image" | "ig_image" | null;
export declare function ruploadFromUrl(x: { fetchImpl?: typeof fetch; uploadUrl: string; token: string; fileUrl: string; timeoutMs?: number }): Promise<Record<string, unknown>>;
export declare function renewLeases(x: { pool: Pool; owner: string; workerId: string; ids: number[]; until: number }): Promise<number>;
