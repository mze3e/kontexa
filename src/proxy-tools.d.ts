import type { RequestListener } from 'node:http';
export interface ProxyIdentity {
  readonly agentId: string; readonly principalId: string; readonly purpose: string;
  readonly delegationId: string; readonly decisionId: string; readonly runId: string;
}
export declare function createProxyToolHandler(config: {
  credential: string;
  tools: Record<string, (args: unknown, identity: ProxyIdentity) => object | Promise<object>>;
}): RequestListener;
