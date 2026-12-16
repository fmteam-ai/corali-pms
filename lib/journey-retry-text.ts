/** 45th review LOW-2/3: what the journey page says after a resend — the real count, for «all» and for one message. */
export function retryResultText(requeued: unknown, all: boolean, el: boolean): string | null {
  if (typeof requeued !== "number") return null;
  if (all) return requeued ? (el ? `Μπήκαν ξανά σε αποστολή: ${requeued}.` : `Queued again: ${requeued}.`) : (el ? "Δεν υπήρχε κάτι για αποστολή." : "Nothing to send.");
  return requeued ? (el ? "Μπήκε ξανά σε αποστολή." : "Queued again.") : (el ? "Δεν μπήκε σε αποστολή — ίσως στέλνεται αυτή τη στιγμή ή έχει ήδη ξανασταλεί, είναι παλαιότερο των 7 ημερών ή η άφιξη επιβεβαιώθηκε χειροκίνητα." : "Not queued — it may be sending right now or already resent, be older than 7 days, or the arrival was confirmed by hand.");
}
