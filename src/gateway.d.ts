export interface RunContext { runId?: string; agentId?: string; sessionId?: string; useCase?: string; workloadToken?: string; purpose?: string; subject?: string; location?: string; principalId?: string; profileHash?: string; scopes?: string[]; entitlements?: string[]; permissions?: string[]; rootRunId?: string; skill?: { name: string; version: string; sha256: string; decisionId: string; evidenceId: string; citations: string[] }; lineage?: import('./delegation.js').Lineage }
export interface KognitaReferences { decisionId: string; evidenceId: string; citations: string[] }
export interface ModelMessage { role: string; content?: string | null; tool_calls?: ToolCall[]; [key: string]: unknown }
export interface ToolCall { id: string; function: { name: string; arguments: string }; type?: string }
export interface Completion { choices: { message: ModelMessage }[]; governance?: KognitaReferences; decisionId?: string; evidenceId?: string; citations?: string[]; [key: string]: unknown }
export declare class KognitaGatewayError extends Error {}
export type ConnectionMode = 'kognita' | 'local';
export declare abstract class ModelClient {
  readonly mode: ConnectionMode; url: string; timeoutMs: number;
  abstract complete(body: { model: string; messages: ModelMessage[]; [key: string]: unknown }, context?: RunContext): Promise<Completion>;
  abstract health(): Promise<true>;
}
export declare class KognitaGatewayClient extends ModelClient {
  readonly mode: 'kognita';
  readonly delegated: boolean;
  matchesDelegation(id: string): boolean;
  openRun(context: RunContext): Promise<string>;
  constructor(config: { gatewayUrl: string; delegationId?: string; timeoutMs?: number });
  url: string; timeoutMs: number;
  complete(body: { model: string; messages: ModelMessage[]; [key: string]: unknown }, context?: RunContext): Promise<Completion>;
  approvalRequest(approvalId: string | number, action: 'verify' | 'decision', body: unknown, context?: RunContext): Promise<Record<string, unknown>>;
  health(): Promise<true>;
}
