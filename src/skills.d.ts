import type { GovernedToolDispatcher, DecisionReferences } from './dispatcher.js';
export interface SkillPermissions { purpose: string; scopes: string[]; entitlements: string[] }
export interface SkillManifest { name: string; version: string; sha256: string; instructions: string; declaredTools: string[]; declaredPermissions: SkillPermissions; metadata?: Record<string, unknown> }
export interface SkillContext { runId: string; agentId: string; workloadToken: string; tokenExpiresAt?: string; purpose: string; scopes: string[]; entitlements: string[]; subject?: string; sessionId?: string }
export type SkillActivation = { status: 'activated'; skill: Readonly<SkillManifest> } & DecisionReferences;
export declare function computeSkillHash(manifest: Omit<SkillManifest, 'sha256'> | SkillManifest): string;
export declare class SkillRegistry {
  register(manifest: SkillManifest): Readonly<SkillManifest>;
  resolve(name: string, version: string, expectedHash: string): Readonly<SkillManifest>;
  activate(input: { name: string; version: string; sha256: string; context: SkillContext; allowedTools: string[]; dispatcher: GovernedToolDispatcher; checkpointStore?: import('./checkpoints.js').CheckpointStore; continuation?: Record<string, unknown> }): Promise<SkillActivation | ({ status: 'suspended' | 'blocked'; checkpointId?: string; approvalId?: string; expiresAt?: string } & DecisionReferences)>;
  resumeActivation(checkpointId: string, input: { checkpointStore: import('./checkpoints.js').CheckpointStore; approvalAdapter: import('./approvals.js').ApprovalAdapter; workloadToken: string; approval?: unknown; complete?: boolean }): Promise<SkillActivation>;
}
