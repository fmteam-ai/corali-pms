/** 45th review LOW-2/3: what the journey page says after a resend — the real count, for «all» and for one message. */
export function retryResultText(requeued: unknown, all: boolean, el: boolean): string | null {
  if (typeof requeued !== "number") return null;
  if (all) return requeued ? (el ? `Μπήκαν ξανά σε αποστολή: ${requeued}.` : `Queued again: ${requeued}.`) : (el ? "Δεν υπήρχε κάτι για αποστολή." : "Nothing to send.");
  return requeued ? (el ? "Μπήκε ξανά σε αποστολή." : "Queued again.") : (el ? "Δεν μπήκε σε αποστολή — ίσως στάλθηκε ήδη ή δεν είναι πια στη λίστα." : "Not queued — it may already have been resent or left the list.");
}
