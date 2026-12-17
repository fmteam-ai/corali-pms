export declare function chunkRefs(source: string): string[];
export declare function completeServerChunks(build: string, target: string, opts?: { check?: boolean }): { checked: number; copied: string[]; missing: string[] };
