// Compile-only checks for the public declarations. Run with:
//   tsc --noEmit --strict --target es2022 --module nodenext --moduleResolution nodenext --types node test/types/step5.types.ts
import type { CheckpointStore, DelegationRunner, DurableCheckpoint, GovernedRuntime, RoutineResult, RunHandle } from '../../src/index.js';

declare const runtime: GovernedRuntime;
declare const runner: DelegationRunner;
declare const store: CheckpointStore;
declare const handle: RunHandle;
declare const routine: RoutineResult;

// r5014662844: fields a caller may omit from run() are optional on the handle.
export const maybeTools: string[] | undefined = handle.allowedTools;
// @ts-expect-error allowedTools can be undefined on an active handle
export const toolCount: number = handle.allowedTools.length;
// @ts-expect-error decisionId can be undefined before the first model call
export const decisionId: string = handle.decisionId;
export const always: [string, string, string, number] = [handle.runId, handle.sessionId, handle.agentId, handle.remainingSteps];

// r5016507540: a skill checkpoint without a continuation returns an activation.
export async function resumed(id: string): Promise<string> {
  for (const result of [await runtime.resumeSkill(id, 'proof'), await runtime.resumeFromCheckpoint(id, 'proof')]) {
    if (result.status === 'activated') return result.skill.name + result.outcome;
  }
  return '';
}

// r5017551400: both stores accept the expiry callback.
export const pending: Promise<DurableCheckpoint[]> = store.listPending({}, expired => { runner.releaseReservation(expired); });

// The routine result carries the retry flag the runner returns.
export const retryable: boolean | undefined = routine.retryable;

// The two checkpoint helpers the package exports.
import { approvalCloser, withSpentSteps } from '../../src/index.js';
const closer = approvalCloser(store, 'id', {});
export const closed: Promise<boolean> = closer().then(() => closer.isClosed());
export const spent: DurableCheckpoint | null = withSpentSteps(null as DurableCheckpoint | null, null);
