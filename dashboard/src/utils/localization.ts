/**
 * Same rule as server/src/services/anchor.ts isLocalizationHealthy(): the
 * mower reports free-form labels (live captures only ever show RUNNING), so
 * deny-list the bad ones instead of waiting for a literal INITIALIZED that
 * never comes. The mapping panel showed a red dot for a healthy RUNNING.
 */
export function isLocalizationHealthy(state: string | null | undefined): boolean {
  if (!state) return false;
  return !/^(not[ _]?initialized|initializing|lost|failed|error)$/i.test(state);
}
