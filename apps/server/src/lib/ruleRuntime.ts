/** Process-local execution feedback; reset on restart and never contains article content. */
export type RuleRun = { at: string; processed: number; matched: number; failed: boolean };
const runs = new Map<string, RuleRun>();
const failures = new Map<string, RuleRun>();

export function recordRuleRun(userId: string, run: RuleRun): void {
  runs.delete(userId);
  runs.set(userId, run);
  if (runs.size > 1000) runs.delete(runs.keys().next().value!);
  if (run.failed) {
    failures.delete(userId);
    failures.set(userId, run);
    if (failures.size > 1000) failures.delete(failures.keys().next().value!);
  }
}

export function lastRuleFailure(userId: string): RuleRun | null {
  return failures.get(userId) ?? null;
}

export function lastRuleRun(userId: string): RuleRun | null {
  return runs.get(userId) ?? null;
}
