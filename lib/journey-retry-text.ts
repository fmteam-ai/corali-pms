/** 45th/48th review: what the journey page says after a resend — the real count. «all»: the failed-messages button;
 * «one»: one message's ↻; «step»: the messages step's «Επανάληψη» (checked again, its messages queued if it names them). */
export type RetryMode = "all" | "one" | "step";

export function retryResultText(requeued: unknown, mode: RetryMode, el: boolean): string | null {
  if (typeof requeued !== "number") return null;
  if (mode === "all") return requeued ? (el ? `Μπήκαν ξανά σε αποστολή: ${requeued}.` : `Queued again: ${requeued}.`) : (el ? "Δεν υπήρχε κάτι για αποστολή." : "Nothing to send.");
  if (mode === "step") return requeued ? (el ? `Έγινε νέα προσπάθεια — μπήκαν ξανά σε αποστολή: ${requeued}.` : `Tried again — queued again: ${requeued}.`) : (el ? "Έγινε νέος έλεγχος — δεν μπήκε κάτι σε αποστολή (δείτε το μήνυμα του βήματος)." : "Checked again — nothing was queued (see the step's message).");
  return requeued ? (el ? "Μπήκε ξανά σε αποστολή." : "Queued again.") : (el ? "Δεν μπήκε σε αποστολή — ίσως στέλνεται αυτή τη στιγμή ή έχει ήδη ξανασταλεί, είναι παλαιότερο των 7 ημερών ή η άφιξη επιβεβαιώθηκε χειροκίνητα." : "Not queued — it may be sending right now or already resent, be older than 7 days, or the arrival was confirmed by hand.");
}

/** 50th review LOW-2: the whole message after a journey action — «already confirmed», a count, or null (the button's own text).
 * Messages queued and then the step confirmed by a colleague: the confirmation cancels the arrival instructions still
 * waiting (they are skipped), so that is said. */
export function journeyActionText(info: { confirmed?: boolean; requeued?: unknown; requeuedInvites?: unknown } | null | undefined, action: string | undefined, hasId: boolean, el: boolean): string | null {
  const n = info?.requeued;
  if (info?.confirmed) {
    if (typeof n !== "number" || n <= 0) return el ? "Το βήμα έχει ήδη επιβεβαιωθεί χειροκίνητα — δεν έγινε τίποτα." : "This step was already confirmed by hand — nothing was done.";
    // (51st review LOW-2: the confirmation stops only arrival instructions not yet being sent; invitations still go)
    const inv = typeof info.requeuedInvites === "number" ? info.requeuedInvites : 0, pre = n - inv;
    const said: string[] = [];
    if (inv) said.push(el ? "η πρόσκληση για online check-in μπήκε κανονικά σε αποστολή" : "the online check-in invitation was queued as usual");
    if (pre) said.push(el ? "οι οδηγίες άφιξης που δεν έχουν αρχίσει να στέλνονται δεν θα σταλούν" : "arrival instructions not already being sent will not be sent");
    return el ? `Μπήκαν σε αποστολή: ${n}. Στο μεταξύ το βήμα επιβεβαιώθηκε χειροκίνητα — ${said.join("· ")}.` : `Queued: ${n}. Meanwhile the step was confirmed by hand — ${said.join("; ")}.`;
  }
  const mode: RetryMode | null = action === "retry" ? "step" : action === "retry_messages" ? (hasId ? "one" : "all") : null;
  return mode ? retryResultText(n, mode, el) : null;
}
