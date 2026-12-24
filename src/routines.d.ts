import type { GovernedToolDispatcher, DecisionReferences } from './dispatcher.js';
import type { SkillRegistry } from './skills.js';
import type { GovernedRuntime } from './runtime.js';
import type { CheckpointStore } from './checkpoints.js';
import type { ApprovalAdapter } from './approvals.js';
import type { ModelMessage } from './gateway.js';
export interface Routine { routineId: string; purpose: string; subject: string; agentId: string; useCase?: string; model: string; messages?: ModelMessage[]; scopes?: string[]; entitlements?: string[]; maxSteps: number; profileHash: string; skill?: { name: string; version: string; sha256: string }; trigger: { type: 'schedule'; intervalMs: number } | { type: 'event'; eventName: string; schema: Record<string, 'string' | 'number' | 'boolean'> } }
export declare class RoutineRegistry { register(routine: Routine): Readonly<Routine>; resolve(id: string): Readonly<Routine> }
export type RoutineResult = { status: 'fired' | 'failed' | 'blocked' | 'suspended'; routineId: string; triggerType: 'schedule' | 'event'; triggerId: string; idempotencyKey: string; decisionId: string | null; evidenceId: string | null; citations: string[]; runId?: string; result?: unknown; reason?: string; retryable?: boolean; checkpointId?: string; approvalId?: string; expiresAt?: string };
export declare class RoutineRunner { constructor(config: { registry: RoutineRegistry; skills?: SkillRegistry; dedupFilePath?: string; dispatcher: GovernedToolDispatcher; runtime: GovernedRuntime; checkpointStore?: CheckpointStore; approvalAdapter?: ApprovalAdapter; now?: () => number }); fire(input: { routineId: string; triggerId?: string; scheduledAt?: string; eventName?: string; payload?: Record<string, unknown>; workloadToken?: string; tokenExpiresAt?: string }): Promise<RoutineResult>; resumeTrigger(checkpointId: string, input: { workloadToken: string; approval?: unknown }): Promise<RoutineResult> }
