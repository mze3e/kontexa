import type { GovernedToolDispatcher, ToolResult, ApprovalDecision } from './dispatcher.js';
import type { RunContext } from './gateway.js';
import type { EnvironmentProfileOptions } from './sandbox.js';
import type { ToolDefinition } from './tools.js';
export declare const MCP_PROTOCOL_VERSION: '2025-03-26';
export type SourceCitation = string | { ref: string };
export interface KognosToolResponse { result: unknown; sourceCitations: SourceCitation[] }
export declare const FIRM_BRAIN_TOOLS: readonly ['whoami', 'get_truth_map', 'get_context_pack', 'get_playbook', 'resolve_source', 'get_passage', 'list_signals_since', 'propose', 'health'];
export type FirmBrainTool = typeof FIRM_BRAIN_TOOLS[number];
export interface KognosContext extends RunContext { agentId: string; runId: string; workloadToken: string; purpose: string }
export interface KognosOptions { proxyUrl: string; profile: EnvironmentProfileOptions; trustedProxyOrigins?: string[]; fetch?: typeof globalThis.fetch }
export declare class KognosClient {
  constructor(options: KognosOptions & { dispatcher: GovernedToolDispatcher });
  call(toolName: FirmBrainTool, args: Record<string, unknown>, context: KognosContext, approval?: ApprovalDecision): Promise<ToolResult>;
  register(): void;
  proposeMemory(kind: string, payload: Record<string, unknown>, context: KognosContext, approval?: ApprovalDecision): Promise<ToolResult>;
  releaseRun(runId: string): void;
  holdRun(runId: string, agentId: string, principalId?: string): void;
}
export declare function registerKognosTools(dispatcher: GovernedToolDispatcher, options: KognosOptions): ToolDefinition[];
