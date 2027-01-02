import type { Outcome, Boundary } from './evolve.js';
import type { ConnectionMode, RunContext } from './gateway.js';
export interface DecisionReferences { decisionId: string; evidenceId: string; citations: string[]; outcome: Outcome; evolveBoundary: Boundary }
export interface SuspendToken { decisionId: string; evidenceId: string; agentId: string; runId: string; toolName: string; argumentsHash: string; requestedAt: string; profileHash?: string; approvalId?: string; expiresAt?: string }
export interface ApprovalDecision { decisionId: string; evidenceId: string; [key: string]: unknown }
export type ToolResult = ({ status: 'suspended'; checkpoint: SuspendToken } | { status: 'executed'; result: unknown }) & DecisionReferences;
export declare class GovernedToolError extends Error { constructor(message: string, details?: Record<string, unknown>); decisionId?: string; evidenceId?: string; citations?: string[]; outcome?: Outcome; evolveBoundary?: Boundary }
export declare function argumentsHash(args: unknown): string;
export interface DecisionRequest { toolName: string; args: unknown; hash: string; context: RunContext; profileHash?: string; approval?: ApprovalDecision }
export declare abstract class ToolDispatcher {
  constructor(config?: { timeoutMs?: number });
  readonly mode: ConnectionMode; timeoutMs: number;
  abstract fork(): ToolDispatcher;
  abstract decision(request: DecisionRequest): Promise<unknown>;
  register(name: string, handler: (args: unknown, context: RunContext) => unknown | Promise<unknown>, profileHash?: string, validate?: (args: unknown, context: RunContext) => void, normalize?: (args: unknown, context: RunContext) => unknown, binding?: { bindingType?: string; rebind?: (profile: import('./sandbox.js').EnvironmentProfile) => { handler: (args: unknown, context: RunContext) => unknown | Promise<unknown>; profileHash?: string; validate?: (args: unknown, context: RunContext) => void; normalize?: (args: unknown, context: RunContext) => unknown }; requiredPermissions?: string[]; requiredScopes?: string[] }): void;
  dispatch(input: { toolName: string; args: unknown; context: RunContext; approval?: ApprovalDecision; beforeHandler?: () => void | Promise<void>; onDecision?: (refs: DecisionReferences) => void }): Promise<ToolResult>;
}
export declare class GovernedToolDispatcher extends ToolDispatcher {
  constructor(config: { proxyUrl: string; timeoutMs?: number });
  readonly mode: 'kognita'; url: string;
  fork(): GovernedToolDispatcher;
  decision(request: DecisionRequest): Promise<unknown>;
}
export declare class KognitaMcpDispatcher extends ToolDispatcher {
  constructor(config: { proxyUrl: string; delegationId: string; tools: string[]; timeoutMs?: number });
  readonly mode: 'kognita';
  readonly delegationId: string;
  readonly endpoint: string;
  fork(): never;
  decision(request: DecisionRequest): Promise<never>;
}
