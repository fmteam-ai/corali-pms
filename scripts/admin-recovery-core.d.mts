export type RecoveryInput = {
  username: string;
  displayName: string;
  email: string;
  password: string;
  resetTwoFactor: boolean;
};

export function validateRecoveryInput(input: Partial<RecoveryInput>): RecoveryInput;

export function applyAdministratorRecovery(
  client: { query(query: string | { text: string; values?: unknown[] }, values?: unknown[]): Promise<{ rowCount: number | null; rows: Array<Record<string, unknown>> }> },
  options: { ownerId: string; input: RecoveryInput; passwordHash: string; now: number },
): Promise<unknown>;

type RecoveryClient = { query(query: string | { text: string; values?: unknown[] }, values?: unknown[]): Promise<{ rowCount: number | null; rows: Array<Record<string, unknown>> }> };
export function clearTotpLastStep(client: RecoveryClient, ownerId: string, staffId: unknown, options?: { inTransaction?: boolean }): Promise<boolean>;
export function resetTwoFactorByUsername(client: RecoveryClient, options: { ownerId: string; username: string; now: number }): Promise<unknown>;
