type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
export declare function stripeKeyMode(key: unknown): "test" | "live" | "unknown";
export declare function stripeKeyAllowed(key: unknown, testEnvironment: boolean | null): boolean;
export declare function testEnvironmentAt(q: Q, ownerId: string): Promise<boolean | null>;
