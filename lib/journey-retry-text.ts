/** 45th/48th review: what the journey page says after a resend — the real count. «all»: the failed-messages button;
 * «one»: one message's ↻; «step»: the messages step's «Επανάληψη» (checked again, its messages queued if it names them). */
export type RetryMode = "all" | "one" | "step";

export function retryResultText(requeued: unknown, mode: RetryMode, el: boolean): string | null {
  if (typeof requeued !== "number") return null;
  if (mode === "all") return requeued ? (el ? `Μπήκαν ξανά σε αποστολή: ${requeued}.` : `Queued again: ${requeued}.`) : (el ? "Δεν υπήρχε κάτι για αποστολή." : "Nothing to send.");
  if (mode === "step") return requeued ? (el ? `Έγινε νέα προσπάθεια — μπήκαν ξανά σε αποστολή: ${requeued}.` : `Tried again — queued again: ${requeued}.`) : (el ? "Έγινε νέος έλεγχος — δεν μπήκε κάτι σε αποστολή (δείτε το μήνυμα του βήματος)." : "Checked again — nothing was queued (see the step's message).");
  return requeued ? (el ? "Μπήκε ξανά σε αποστολή." : "Queued again.") : (el ? "Δεν μπήκε σε αποστολή — ίσως στέλνεται αυτή τη στιγμή ή έχει ήδη ξανασταλεί, είναι παλαιότερο των 7 ημερών ή η άφιξη επιβεβαιώθηκε χειροκίνητα." : "Not queued — it may be sending right now or already resent, be older than 7 days, or the arrival was confirmed by hand.");
}
