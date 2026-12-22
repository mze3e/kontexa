import type { GovernedToolDispatcher } from './dispatcher.js';
import type { EnvironmentProfileOptions } from './sandbox.js';
import type { SecretResolver } from './secrets.js';
export interface GovernedToolsOptions { profile: EnvironmentProfileOptions; secretResolver?: SecretResolver; fetch?: typeof globalThis.fetch }
export interface ToolDefinition { type: 'function'; function: { name: string; description: string; parameters: { type: 'object'; properties: Record<string, unknown>; required: string[]; additionalProperties?: boolean } } }
export declare function registerGovernedTools(dispatcher: GovernedToolDispatcher, options: GovernedToolsOptions): ToolDefinition[];
