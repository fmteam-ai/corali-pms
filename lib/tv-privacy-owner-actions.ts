// v207 final validation plan (owner 4/12/2026): the tv-privacy actions that change WHAT a TV may remove at check-out,
// or WHICH Google accounts are the hotel's, need the owner with a fresh password + 2FA code (logged). The normal
// automatic check-out never goes through them and never asks for any verification.
export const OWNER_2FA_ACTIONS = ["removeProfiles", "removeAccounts", "classifyAccount", "protectIdentity", "unprotectIdentity"] as const;
export const needsOwner2fa = (action: string): boolean => (OWNER_2FA_ACTIONS as readonly string[]).includes(action);
