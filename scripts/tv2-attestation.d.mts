export declare function googleRootKeys(): Set<string>;
export declare function keyDescription(der: Buffer): { attestationSecurityLevel: number; keymasterSecurityLevel: number; challenge: Buffer } | null;
export declare function verifyAttestation(x: { chain: unknown; spkiB64: string; challenge: string; now?: number; trustedRoots?: Set<string> }): { result: "HARDWARE_VERIFIED" | "SOFTWARE" | "NONE" | "INVALID"; level: string | null; detail: string };
