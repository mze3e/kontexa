import type { AgentManifest } from './evolve.js';
import type { EventStream, GovernanceReferences } from './agui.js';
import type { KognitaGatewayClient, ModelMessage, RunContext, ToolCall } from './gateway.js';
import type { GovernedToolDispatcher, SuspendToken, ApprovalDecision } from './dispatcher.js';
export interface RuntimeState { messages: ModelMessage[]; model: string; tools?: unknown[]; context: RunContext; steps: number }
export interface Checkpoint { pending: SuspendToken; state: RuntimeState; toolCall: ToolCall; remainingCalls: ToolCall[] }
export type RunResult = ({ status: 'finished'; message: ModelMessage } | { status: 'suspended'; checkpoint: Checkpoint }) & GovernanceReferences;
export interface ChannelAdapter { handle(input: { messages: ModelMessage[]; model: string; tools?: unknown[]; sessionId?: string; runId?: string }): Promise<RunResult> }
export declare class GovernedRuntime {
  constructor(config: { manifest: AgentManifest; gateway: KognitaGatewayClient; dispatcher: GovernedToolDispatcher; events?: EventStream; hooks?: { onEvent?: (event: import('./agui.js').AGUIEvent) => void } });
  manifest: AgentManifest; gateway: KognitaGatewayClient; dispatcher: GovernedToolDispatcher; events: EventStream;
  emit(type: import('./agui.js').EventType, fields: Record<string, unknown>): import('./agui.js').AGUIEvent;
  run(input: { messages: ModelMessage[]; model: string; tools?: unknown[]; sessionId?: string; runId?: string; workloadToken?: string }): Promise<RunResult>;
  resume(checkpoint: Checkpoint, approval: ApprovalDecision, options?: { workloadToken?: string }): Promise<RunResult>;
}
