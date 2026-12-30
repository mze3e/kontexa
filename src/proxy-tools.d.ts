import type { RequestListener } from 'node:http';
export interface ProxyIdentity {
  readonly agentId: string; readonly principalId: string; readonly purpose: string;
  readonly delegationId: string; readonly decisionId: string; readonly runId: string;
}
export declare function createProxyToolHandler(config: {
  credential: string;
  tools: Record<string, (args: unknown, identity: ProxyIdentity) => object | Promise<object>>;
}): RequestListener;
export declare function createProxyFileHandler(config: {
  credential: string;
  bindings: Array<{identity: Omit<ProxyIdentity, 'decisionId'>; workspaceRoot: string;
    files: string[]; maxFileBytes?: number}>;
}): Promise<RequestListener>;
