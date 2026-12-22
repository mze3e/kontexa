import { GovernedRuntime } from './runtime.js';
import { GovernedToolDispatcher } from './dispatcher.js';
import { randomUUID } from 'node:crypto';
import { relative, isAbsolute } from 'node:path';
import { createEnvironmentProfile } from './sandbox.js';
import { decide, freeze, required, scrub, subset, token } from './step5-common.js';
export class DelegationRunner {
  constructor({ dispatcher, runtime, checkpointStore, maxDelegationDepth = 2, hardStepCeiling = 100 }) { if (!(dispatcher instanceof GovernedToolDispatcher) || !(runtime instanceof GovernedRuntime) || !Number.isSafeInteger(maxDelegationDepth) || maxDelegationDepth < 1 || !Number.isSafeInteger(hardStepCeiling) || hardStepCeiling < 1) throw new TypeError('Invalid delegation configuration'); Object.assign(this, { dispatcher, runtime, checkpointStore: checkpointStore ?? runtime.checkpointStore, maxDelegationDepth, hardStepCeiling }); }
  async delegate({ parentHandle, parent: suppliedParent, child, workloadToken, tokenExpiresAt, childWorkloadToken, childTokenExpiresAt }) {
    const handle = parentHandle ?? suppliedParent;
    if (!handle || this.runtime.getActiveRunHandle(handle.runId) !== handle) throw new Error('Active parent handle required');
    const { reserveSteps, workloadToken: parentCredential, ...snapshot } = handle;
    const parent = freeze(structuredClone(snapshot)); child = freeze(structuredClone(child));
    if (workloadToken !== parentCredential) throw new Error('Parent workload token mismatch');
    for (const key of ['runId','sessionId','agentId','purpose','subject','profileHash','decisionId','evidenceId']) required(parent?.[key], `parent ${key}`);
    required(child?.agentId, 'child agentId');
    for (const key of ['allowedTools','scopes','entitlements','permissions']) subset(child[key], parent[key], key);
    if (child.purpose !== parent.purpose || child.subject !== parent.subject) throw new Error('Child identity or purpose exceeds parent authority');
    for (const key of ['principalId', 'location', 'useCase']) if (child[key] !== undefined && child[key] !== parent[key]) throw new Error(`Child ${key} exceeds parent authority`);
    const parentProfile = validateProfile(parent.sandboxProfile, parent.profileHash);
    const childProfile = validateProfile(child.sandboxProfile, child.profileHash); assertNarrower(parentProfile, childProfile);
    if (parent.lineage && parent.delegationDepth === undefined) throw new Error('Delegation depth required for lineage');
    const depth = parent.delegationDepth ?? 0; if (!Number.isSafeInteger(depth) || depth < 0 || (parent.lineage && depth !== parent.lineage.delegationDepth) || depth + 1 > this.maxDelegationDepth) throw new Error('Delegation depth exceeded');
    if (!Number.isSafeInteger(child.maxSteps) || child.maxSteps < 1 || child.maxSteps > this.hardStepCeiling || child.maxSteps > this.runtime.manifest.stepCap || child.maxSteps > parent.remainingSteps) throw new Error('Child step cap exceeded');
    const credential = childWorkloadToken ?? workloadToken;
    if (child.agentId !== parent.agentId && (!childWorkloadToken || childWorkloadToken === workloadToken)) throw new Error('Distinct child workload token required');
    token({ workloadToken, tokenExpiresAt }); token({ workloadToken: credential, tokenExpiresAt: childTokenExpiresAt });
    const restricted = this.restrictedDispatcher(child);
    handle.reserveSteps(child.maxSteps);
    const runId = randomUUID(); const lineage = freeze({ parentRunId: parent.runId, parentSessionId: parent.sessionId, parentAgentId: parent.agentId, parentDecisionId: parent.decisionId, parentEvidenceId: parent.evidenceId, delegationDepth: depth + 1, rootRunId: parent.rootRunId ?? parent.runId });
    const refs = await this.decide(parent, child, lineage, runId, workloadToken, tokenExpiresAt);
    if (refs.outcome === 'HUMAN_APPROVAL') {
      if (!this.checkpointStore || !refs.approvalId) throw new Error('Checkpoint store and approval ID required');
      const checkpointId = randomUUID(); const now = new Date().toISOString();
      await this.checkpointStore.save({ kind: 'delegation', checkpointId, parent, child, lineage, runId, approvalId: refs.approvalId, decisionId: refs.decisionId, evidenceId: refs.evidenceId, expiresAt: refs.expiresAt ?? null, status: 'pending', createdAt: now, updatedAt: now });
      return { status: 'suspended', checkpointId, ...refs, lineage };
    }
    if (refs.outcome !== 'ALLOW') return { status: 'blocked', ...refs, lineage };
    return this.execute(parent, child, lineage, runId, refs, credential, workloadToken, restricted);
  }
  async decide(parent, child, lineage, runId, workloadToken, tokenExpiresAt, approvalId) {
    const context = { runId: parent.runId, sessionId: parent.sessionId, agentId: parent.agentId, purpose: parent.purpose, subject: parent.subject, workloadToken, tokenExpiresAt, lineage, rootRunId: lineage.rootRunId, scopes: parent.scopes, entitlements: parent.entitlements, ...(approvalId ? { approvalId } : {}) };
    const { sandboxProfile: _sandboxProfile, tools: _tools, ...decisionChild } = child;
    return decide(this.dispatcher, 'agent.delegate', { child: { ...decisionChild, runId }, lineage, ...(approvalId ? { approvalId } : {}) }, context);
  }
  async resumeDelegation({ checkpointId, workloadToken, childWorkloadToken, tokenExpiresAt, childTokenExpiresAt, approvalId }) {
    if (!this.checkpointStore) throw new Error('Checkpoint store required');
    const record = await this.checkpointStore.get(checkpointId);
    if (!record || record.kind !== 'delegation' || !['pending', 'approved'].includes(record.status)) throw new Error('Checkpoint is not pending');
    if (record.expiresAt && (!Number.isFinite(Date.parse(record.expiresAt)) || Date.parse(record.expiresAt) <= Date.now())) { await this.checkpointStore.markClosed(checkpointId, 'expired', {}); throw new Error('Checkpoint expired'); }
    if (!approvalId || String(approvalId) !== String(record.approvalId)) throw new Error('Approval ID mismatch');
    const { parent, child, lineage, runId } = record;
    if (parent.agentId !== this.runtime.manifest.agentId || parent.useCase !== this.runtime.manifest.useCase) throw new Error('Checkpoint does not match runtime');
    const credential = childWorkloadToken ?? workloadToken;
    if (child.agentId !== parent.agentId && (!childWorkloadToken || childWorkloadToken === workloadToken)) throw new Error('Distinct child workload token required');
    token({ workloadToken, tokenExpiresAt }); token({ workloadToken: credential, tokenExpiresAt: childTokenExpiresAt });
    const restricted = this.restrictedDispatcher(child);
    const refs = await this.decide(parent, child, lineage, runId, workloadToken, tokenExpiresAt, approvalId);
    if (refs.outcome !== 'ALLOW' || String(refs.approvalId) !== String(record.approvalId)) throw new Error('Kognita did not verify the approval');
    await this.checkpointStore.claimResuming(checkpointId);
    try { return await this.execute(parent, child, lineage, runId, refs, credential, workloadToken, restricted); }
    finally { await this.checkpointStore.markResumed(checkpointId, { decisionId: refs.decisionId, evidenceId: refs.evidenceId }); }
  }
  restrictedDispatcher(child) {
    const source = this.runtime;
    const restricted = new GovernedToolDispatcher({ proxyUrl: source.dispatcher.url, timeoutMs: source.dispatcher.timeoutMs });
    for (const name of child.allowedTools) {
      let entry = source.dispatcher.handlers.get(name);
      if (!entry) throw new Error('Child tool is not registered');
      if (entry.bindingType !== 'remote' && entry.profileHash !== child.profileHash && entry.rebind) entry = entry.rebind(child.sandboxProfile);
      if (!entry || (entry.bindingType !== 'remote' && entry.profileHash !== child.profileHash)) throw new Error('Child tool sandbox profile mismatch');
      restricted.register(name, entry.handler, entry.profileHash, entry.validate, entry.normalize, { ...(entry.bindingType ? { bindingType: entry.bindingType } : {}), ...(entry.rebind ? { rebind: entry.rebind } : {}) });
    }
    return restricted;
  }
  childRuntime(child, restricted = this.restrictedDispatcher(child)) {
    const source = this.runtime;
    return new GovernedRuntime({ manifest: { ...source.manifest, agentId: child.agentId, stepCap: Math.min(source.manifest.stepCap, child.maxSteps) }, gateway: source.gateway, dispatcher: restricted, events: source.events, skillRegistry: source.skillRegistry, checkpointStore: this.checkpointStore ?? source.checkpointStore, approvalAdapter: source.approvalAdapter });
  }
  async resumeChild({ checkpointId, childWorkloadToken, childTokenExpiresAt, approvalId, approval }) {
    if (!this.checkpointStore) throw new Error('Checkpoint store required');
    token({ workloadToken: childWorkloadToken, tokenExpiresAt: childTokenExpiresAt });
    const record = await this.checkpointStore.get(checkpointId);
    const state = record?.resumePayload?.state;
    if (!state?.context?.lineage || state.context.lineage.parentAgentId !== this.runtime.manifest.agentId || !state.sandboxProfile || !Array.isArray(state.allowedTools) || record.agentId !== state.context.agentId || state.context.useCase !== this.runtime.manifest.useCase || !Number.isSafeInteger(state.maxSteps) || state.maxSteps < 1 || state.maxSteps > this.runtime.manifest.stepCap || state.maxSteps > this.hardStepCeiling) throw new Error('Invalid child checkpoint');
    if (!approvalId || String(approvalId) !== String(record.approvalId)) throw new Error('Approval ID mismatch');
    validateProfile(state.sandboxProfile, state.context.profileHash);
    const child = { agentId: record.agentId, maxSteps: state.maxSteps, allowedTools: state.allowedTools, sandboxProfile: state.sandboxProfile, profileHash: state.context.profileHash };
    return this.childRuntime(child).resumeFromCheckpoint(checkpointId, approval, { workloadToken: childWorkloadToken });
  }
  async execute(parent, child, lineage, runId, refs, credential, parentCredential, restricted) {
    const runtime = this.childRuntime(child, restricted);
    const result = await runtime.run({ messages: child.messages, model: child.model, tools: child.tools, skill: child.skill, runId, sessionId: randomUUID(), workloadToken: credential, lineage, rootRunId: lineage.rootRunId, delegationDepth: lineage.delegationDepth, purpose: parent.purpose, subject: parent.subject, principalId: parent.principalId, location: parent.location, allowedTools: child.allowedTools, scopes: child.scopes, entitlements: child.entitlements, permissions: child.permissions, maxSteps: child.maxSteps, profileHash: child.profileHash, sandboxProfile: child.sandboxProfile, decisionId: refs.decisionId, evidenceId: refs.evidenceId });
    const output = result.status === 'suspended' ? { status: 'suspended', checkpointId: result.checkpoint?.checkpointId ?? result.checkpointId, approvalId: result.checkpoint?.pending?.approvalId ?? result.approvalId, decisionId: result.decisionId, evidenceId: result.evidenceId, expiresAt: result.checkpoint?.pending?.expiresAt ?? result.expiresAt, runId, lineage, result } : { status: 'delegated', runId, lineage, ...refs, result };
    return scrub(scrub(output, credential), parentCredential);
  }
}

function validateProfile(input, hash) {
  if (!input || typeof input !== 'object') throw new TypeError('Sandbox profile required');
  const keys = ['name', 'workspaceRoot', 'readOnly', 'allowedHosts', 'allowedSchemes', 'allowPrivateNetwork', 'allowedCommands', 'allowedEnv', 'allowedSecretEnv', 'unsafeUnisolatedShell', 'timeoutMs', 'maxOutputBytes', 'maxFileBytes', 'maxRedirects', 'profileHash'];
  if (Object.keys(input).some(key => !keys.includes(key))) throw new TypeError('Unknown sandbox profile field');
  const profile = createEnvironmentProfile(input);
  if (hash !== profile.profileHash || (input.profileHash !== undefined && input.profileHash !== hash)) throw new Error('Sandbox profile hash mismatch');
  return profile;
}
function assertNarrower(parent, child) {
  const path = relative(parent.workspaceRoot, child.workspaceRoot);
  if (path === '..' || path.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(path)) throw new Error('Sandbox workspace exceeds parent');
  for (const key of ['allowedHosts', 'allowedSchemes', 'allowedCommands', 'allowedEnv', 'allowedSecretEnv']) subset(child[key], parent[key], key);
  for (const key of ['timeoutMs', 'maxOutputBytes', 'maxFileBytes', 'maxRedirects']) if (child[key] > parent[key]) throw new Error(`Sandbox ${key} exceeds parent`);
  if (parent.readOnly && !child.readOnly || !parent.allowPrivateNetwork && child.allowPrivateNetwork || !parent.unsafeUnisolatedShell && child.unsafeUnisolatedShell) throw new Error('Sandbox permissions exceed parent');
}
