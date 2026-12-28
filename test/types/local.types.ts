// Compile-only checks for the local mode declarations. Run as in step5.types.ts.
import { GovernedRuntime, GovernedToolDispatcher, KognitaGatewayClient, LocalApprovals, LocalModelClient, LocalToolDispatcher, ModelClient, registerKognosTools, ToolDispatcher } from '../../src/index.js';
import type { AgentManifest, ConnectionMode, EnvironmentProfileOptions } from '../../src/index.js';

declare const manifest: AgentManifest;
declare const profile: EnvironmentProfileOptions;
const dispatcher = new LocalToolDispatcher({ alwaysDo: ['a'], askFirst: ['b'], approvals: new LocalApprovals({ expiresInMs: 1000 }) });
const runtime = new GovernedRuntime({ manifest, dispatcher, gateway: new LocalModelClient({ baseUrl: 'https://models.example/v1', apiKeyEnv: 'KEY' }) });
export const mode: ConnectionMode = runtime.mode;
export const governed = new GovernedRuntime({ manifest, dispatcher: new GovernedToolDispatcher({ proxyUrl: 'https://k.example' }), gateway: new KognitaGatewayClient({ gatewayUrl: 'https://k.example' }) });
// @ts-expect-error a connection cannot be replaced
runtime.dispatcher = dispatcher;
// @ts-expect-error a key is given by name only
new LocalModelClient({ baseUrl: 'https://models.example/v1', apiKey: 'x' });
registerKognosTools(dispatcher, { url: 'https://kognos.example/mcp', tokenEnv: 'KOGNOS_TOKEN', profile });
// @ts-expect-error a direct address and a proxy cannot both be given
registerKognosTools(dispatcher, { url: 'https://kognos.example/mcp', proxyUrl: 'https://k.example/mcp', profile });
class OwnTools extends ToolDispatcher { readonly mode = 'local'; constructor() { super({ timeoutMs: 50 }); } fork() { return new OwnTools(); } async decision() { return {}; } }
new OwnTools();
// @ts-expect-error a tool connection must supply fork()
class NoFork extends ToolDispatcher { readonly mode = 'local'; async decision() { return {}; } }
// @ts-expect-error a model connection must supply complete() and health()
class NoCalls extends ModelClient { readonly mode = 'local'; }
