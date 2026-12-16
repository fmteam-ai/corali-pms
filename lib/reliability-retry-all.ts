/**
 * «Επανάληψη όλων» on a reliability area: shown when more than one item can simply be retried, and it runs that retry
 * kind for all. 38th review M1: only a «retry_…» action counts — a choice a person makes for one item (send an
 * uncertain message again, mark it as sent) never goes «all»; it has no meaning without its id. 43rd review: neither
 * does an item marked noAll (a message left waiting for days — sent only on its own, by choice).
 */
export type RetryableItem = { action?: { type: string; id?: number | null }; altAction?: unknown; noAll?: boolean };

export function retryAllType(items: readonly RetryableItem[]): string | null {
  const retryable = items.filter((i) => i.action?.id && !i.altAction && !i.noAll && i.action.type.startsWith("retry_"));
  return retryable.length > 1 ? retryable[0].action!.type : null;
}
