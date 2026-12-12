export const ROLES: Record<string, string[]>;
export const DENY_EN: string[];
export const DENY: string[];
export const DENY_LAUNCHER: string[];
export function deniedLauncher(s: unknown): boolean;
export function denied(s: unknown): boolean;
export function kv(text: string): Record<string, string>;
export function parseStrings(text: string): Record<string, Record<string, string>>;
export function parseUi(xml: string): { id: string; text: string; desc: string; pkg: string; clickable: boolean }[];
export interface PackCheck { id: string; state: "PASS" | "FAIL" | "MISSING" | "REVIEW"; detail: string }
export interface PackResult {
  verdict: "NO_PACK" | "INCOMPLETE" | "READY_FOR_CODE_REVIEW";
  reason?: string;
  pack: { id: string; googleTv: boolean; fingerprintPrefix: string; sdk: number; language: string; gRemove: string[]; lOk: string[]; gSwitch: string[]; lTitle: string[]; lActivity: string; labels: Record<string, string[]> };
  java: string;
  checks: PackCheck[];
  note: string;
}
export function makePack(evDir: string, opt?: { strings?: string | null; launcherStrings?: string | null }): PackResult;
export const FAMILIES: [string, string][];
export interface DerivedPack { verdict: "NO_PACK" | "DERIVED_FROM_FIRMWARE_STRINGS"; reason?: string; pack: PackResult["pack"]; java: string; note: string }
export function derivePack(r: PackResult | { verdict: string }, opt: { strings?: string | null; launcherStrings?: string | null; toLang: string }): DerivedPack;
export const ACCOUNT_DATA_PREVIEWS: string[];
export function containsWord(l: string, d: string): boolean;
