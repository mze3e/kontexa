import type { DelegationParent } from './delegation.js';
import type { SkillActivation } from './skills.js';
import type { CheckpointStore } from './checkpoints.js';
import type { AgentManifest } from './evolve.js';
import type { EventStream, GovernanceReferences } from './agui.js';
import type { ModelClient, ModelMessage, RunContext, ToolCall } from './gateway.js';
import type { ToolDispatcher, SuspendToken, ApprovalDecision } from './dispatcher.js';
export interface RuntimeState { messages: ModelMessage[]; model: string; tools?: unknown[]; context: RunContext; steps: number; maxSteps: number; allowedTools?: string[]; remainingSteps?: number; reservations?: Record<string, number> }
export type { SuspendToken } from './dispatcher.js';
export interface Checkpoint { pending: SuspendToken; state: RuntimeState; toolCall: ToolCall; remainingCalls: ToolCall[]; checkpointId?: string }
export type RunResult = ({ status: 'finished'; message: ModelMessage } | { status: 'suspended'; checkpoint: Checkpoint } | { status: 'suspended'; checkpointId?: string; approvalId?: string; expiresAt?: string }) & GovernanceReferences;
export interface ChannelAdapter { handle(input: { messages: ModelMessage[]; model: string; tools?: unknown[]; sessionId?: string; runId?: string }): Promise<RunResult> }
// A handle carries only what the run was started with. DelegationRunner.delegate checks that the authority is complete.
export interface RunHandle extends Partial<Omit<DelegationParent, 'runId' | 'sessionId' | 'agentId' | 'remainingSteps'>>, Pick<DelegationParent, 'runId' | 'sessionId' | 'agentId' | 'remainingSteps'> { readonly workloadToken?: string; reservedSteps(childRunId?: string): number; reserveSteps(count: number, childRunId?: string): void; releaseSteps(count: number, childRunId?: string): void; consumeStep(): void; noteReservedUse(count: number, childRunId?: string): void }
export declare class GovernedRuntime {
  constructor(config: { manifest: AgentManifest; gateway: ModelClient; dispatcher: ToolDispatcher; events?: EventStream; checkpointStore?: CheckpointStore; skillRegistry?: import('./skills.js').SkillRegistry; approvalAdapter?: import('./approvals.js').ApprovalAdapter; hooks?: { onEvent?: (event: import('./agui.js').AGUIEvent) => void } });
  manifest: AgentManifest; readonly mode: import('./gateway.js').ConnectionMode; readonly gateway: ModelClient; readonly dispatcher: ToolDispatcher; events: EventStream;
  getActiveRunHandle(runId: string): RunHandle | undefined;
  emit(type: import('./agui.js').EventType, fields: Record<string, unknown>): import('./agui.js').AGUIEvent;
  run(input: { messages: ModelMessage[]; model: string; tools?: unknown[]; sessionId?: string; runId?: string; workloadToken?: string; purpose?: string; subject?: string; location?: string; principalId?: string; lineage?: import('./delegation.js').Lineage; allowedTools?: string[]; maxSteps?: number; skill?: { name: string; version: string; sha256?: string }; scopes?: string[]; entitlements?: string[]; permissions?: string[]; profileHash?: string; sandboxProfile?: import('./sandbox.js').EnvironmentProfile; decisionId?: string; evidenceId?: string; delegationDepth?: number; rootRunId?: string }): Promise<RunResult>;
  resumeSkill(checkpointId: string, approval: unknown, options?: { workloadToken?: string }): Promise<RunResult | SkillActivation>;
  resumeFromCheckpoint(checkpointId: string, approvalTokenOrVerification: unknown, options?: { workloadToken?: string; purpose?: string; subject?: string; location?: string; principalId?: string }): Promise<RunResult | SkillActivation>;
  resume(checkpoint: Checkpoint, approval: ApprovalDecision, options?: { workloadToken?: string; purpose?: string; subject?: string; location?: string; principalId?: string }): Promise<RunResult>;
}
