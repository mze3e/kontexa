import type { ApprovalAdapter, ApprovalRequest, ApprovalResult } from './approvals.js';
import type { CheckpointStore } from './checkpoints.js';
import type { DecisionRequest, ToolDispatcher } from './dispatcher.js';
import type { Completion, ModelClient, ModelMessage, RunContext } from './gateway.js';
export declare class LocalModelError extends Error {}
export declare class LocalModelClient extends ModelClient {
  constructor(config: { baseUrl: string; apiKeyEnv?: string; env?: Record<string, string | undefined>; timeoutMs?: number });
  readonly mode: 'local'; apiKeyEnv?: string;
  complete(body: { model: string; messages: ModelMessage[]; [key: string]: unknown }, context?: RunContext): Promise<Completion>;
  health(): Promise<true>;
}
export interface LocalApprovalBinding { decisionId: string; evidenceId: string; runId: string; agentId: string; toolName: string; argumentsHash: string }
export declare class LocalApprovals implements ApprovalAdapter {
  constructor(config?: { store?: CheckpointStore; expiresInMs?: number });
  readonly mode: 'local'; store: CheckpointStore; expiresInMs: number;
  open(binding: LocalApprovalBinding): Promise<{ approvalId: string; expiresAt: string }>;
  verify(request: ApprovalRequest): Promise<ApprovalResult>;
  decide(request: ApprovalRequest): Promise<ApprovalResult>;
  use(approvalId: string): Promise<void>;
}
export declare class LocalToolDispatcher extends ToolDispatcher {
  constructor(config?: { alwaysDo?: readonly string[]; askFirst?: readonly string[]; approvals?: LocalApprovals; timeoutMs?: number });
  readonly mode: 'local'; readonly alwaysDo: readonly string[]; readonly askFirst: readonly string[]; readonly approvals: LocalApprovals;
  fork(): LocalToolDispatcher;
  decision(request: DecisionRequest): Promise<unknown>;
}
