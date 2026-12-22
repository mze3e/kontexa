import { GovernedRuntime } from './runtime.js';
import { GovernedToolDispatcher, argumentsHash } from './dispatcher.js';
import { randomUUID } from 'node:crypto';
import { relative, isAbsolute } from 'node:path';
import { createEnvironmentProfile } from './sandbox.js';
import { decide, freeze, required, scrub, subset, token } from './step5-common.js';
export class DelegationRunner {
  constructor({ dispatcher, runtime, checkpointStore, approvalAdapter, maxDelegationDepth = 2, hardStepCeiling = 100 }) { if (!(dispatcher instanceof GovernedToolDispatcher) || !(runtime instanceof GovernedRuntime) || !Number.isSafeInteger(maxDelegationDepth) || maxDelegationDepth < 1 || !Number.isSafeInteger(hardStepCeiling) || hardStepCeiling < 1) throw new TypeError('Invalid delegation configuration'); Object.assign(this, { dispatcher, runtime, checkpointStore: checkpointStore ?? runtime.checkpointStore, approvalAdapter: approvalAdapter ?? runtime.approvalAdapter, maxDelegationDepth, hardStepCeiling, runtimes: [runtime] }); }
  getActiveRunHandle(runId) { for (const runtime of this.runtimes) { const handle = runtime.getActiveRunHandle(runId); if (handle) return handle; } }
  ownerRuntime(handle) { return this.runtimes.find(runtime => runtime.getActiveRunHandle(handle.runId) === handle); }
  async delegate({ parentHandle, parent: suppliedParent, child, workloadToken, tokenExpiresAt, childWorkloadToken, childTokenExpiresAt }) {
    const handle = parentHandle ?? suppliedParent;
    if (!handle || !this.ownerRuntime(handle)) throw new Error('Active parent handle required');
    const { reserveSteps, releaseSteps, consumeStep, clearCredential, noteReservedUse, workloadToken: parentCredential, ...snapshot } = handle;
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
    if (typeof child.model !== 'string' || !child.model || !Array.isArray(child.messages)) throw new TypeError('Messages and model are required');
    if (child.skill) {
      if (!this.runtime.skillRegistry) throw new Error('Skill registry required');
      const skill = this.runtime.skillRegistry.resolve(child.skill.name, child.skill.version, child.skill.sha256);
      subset(skill.declaredTools, child.allowedTools, 'tools');
      if (skill.declaredPermissions.purpose !== child.purpose) throw new Error('Skill purpose mismatch');
      subset(skill.declaredPermissions.scopes, child.scopes, 'scopes');
      subset(skill.declaredPermissions.entitlements, child.entitlements, 'entitlements');
    }
    const credential = childWorkloadToken;
    if (!childWorkloadToken || childWorkloadToken === workloadToken) throw new Error('Distinct child workload token required');
    token({ workloadToken, tokenExpiresAt }); token({ workloadToken: credential, tokenExpiresAt: childTokenExpiresAt });
    const restricted = this.restrictedDispatcher(child);
    handle.reserveSteps(child.maxSteps);
    const runId = randomUUID(); const lineage = freeze({ parentRunId: parent.runId, parentSessionId: parent.sessionId, parentAgentId: parent.agentId, parentDecisionId: parent.decisionId, parentEvidenceId: parent.evidenceId, delegationDepth: depth + 1, rootRunId: parent.rootRunId ?? parent.runId, rootAgentId: parent.lineage?.rootAgentId ?? parent.agentId });
    let refs;
    try { refs = await this.decide(parent, child, lineage, runId, workloadToken, tokenExpiresAt); }
    catch (error) { handle.releaseSteps(child.maxSteps); throw error; }
    if (refs.outcome === 'HUMAN_APPROVAL') {
      if (!this.checkpointStore || !refs.approvalId) { handle.releaseSteps(child.maxSteps); throw new Error('Checkpoint store and approval ID required'); }
      const checkpointId = randomUUID(); const now = new Date().toISOString();
      const toolArgs = this.decisionArgs(child, lineage, runId);
      await this.checkpointStore.save({ kind: 'delegation', checkpointId, runId: parent.runId, sessionId: parent.sessionId, agentId: parent.agentId, toolName: 'agent.delegate', toolArgs, argumentsHash: argumentsHash(toolArgs), approvalId: refs.approvalId, decisionId: refs.decisionId, evidenceId: refs.evidenceId, citations: refs.citations, expiresAt: refs.expiresAt ?? null, status: 'pending', createdAt: now, updatedAt: now, resumePayload: { kind: 'delegation', parent, child, lineage, runId, reservedSteps: child.maxSteps } });
      return { status: 'suspended', checkpointId, ...refs, lineage };
    }
    if (refs.outcome !== 'ALLOW') { handle.releaseSteps(child.maxSteps); return { status: 'blocked', ...refs, lineage }; }
    return this.execute(parent, child, lineage, runId, refs, credential, workloadToken, restricted);
  }
  async decide(parent, child, lineage, runId, workloadToken, tokenExpiresAt, approvalId) {
    const context = { runId: parent.runId, sessionId: parent.sessionId, agentId: parent.agentId, purpose: parent.purpose, subject: parent.subject, principalId: parent.principalId, location: parent.location, useCase: parent.useCase, workloadToken, tokenExpiresAt, lineage, rootRunId: lineage.rootRunId, scopes: parent.scopes, entitlements: parent.entitlements, ...(approvalId ? { approvalId } : {}) };
    return decide(this.dispatcher, 'agent.delegate', this.decisionArgs(child, lineage, runId), context);
  }
  decisionArgs(child, lineage, runId) {
    const { sandboxProfile: _sandboxProfile, tools: _tools, ...decisionChild } = child;
    return { child: { ...decisionChild, runId }, lineage };
  }
  async resumeDelegation({ checkpointId, workloadToken, childWorkloadToken, tokenExpiresAt, childTokenExpiresAt, approvalId, approval }) {
    if (!this.checkpointStore) throw new Error('Checkpoint store required');
    const record = await this.checkpointStore.get(checkpointId);
    if (!record || record.kind !== 'delegation' || !['pending', 'approved'].includes(record.status)) throw new Error('Checkpoint is not pending');
    if (record.expiresAt && (!Number.isFinite(Date.parse(record.expiresAt)) || Date.parse(record.expiresAt) <= Date.now())) { await this.checkpointStore.markClosed(checkpointId, 'expired', {}); this.releaseReservation(record); throw new Error('Checkpoint expired'); }
    if (!approvalId || String(approvalId) !== String(record.approvalId)) throw new Error('Approval ID mismatch');
    const { parent, child, lineage, runId } = record.resumePayload ?? record;
    if ((parent.agentId !== this.runtime.manifest.agentId && lineage?.rootAgentId !== this.runtime.manifest.agentId) || parent.useCase !== this.runtime.manifest.useCase) throw new Error('Checkpoint does not match runtime');
    const credential = childWorkloadToken;
    if (!childWorkloadToken || childWorkloadToken === workloadToken) throw new Error('Distinct child workload token required');
    token({ workloadToken, tokenExpiresAt }); token({ workloadToken: credential, tokenExpiresAt: childTokenExpiresAt });
    const restricted = this.restrictedDispatcher(child);
    const context = { runId: parent.runId, sessionId: parent.sessionId, agentId: parent.agentId, purpose: parent.purpose, subject: parent.subject, workloadToken };
    const verified = await this.approvalAdapter.verify({ approvalId: record.approvalId, approval, decisionId: record.decisionId, evidenceId: record.evidenceId, runId: record.runId, agentId: record.agentId, toolName: record.toolName, argumentsHash: record.argumentsHash }, context);
    if (['denied', 'expired', 'cancelled'].includes(verified.status)) { await this.checkpointStore.markClosed(checkpointId, verified.status, {}); this.releaseReservation(record); throw new Error(`Approval ${verified.status}`); }
    if (verified.approved !== true || typeof verified.approver !== 'string' || !verified.approver.trim() || String(verified.approvalId) !== String(record.approvalId) || verified.argumentsHash !== record.argumentsHash) throw new Error('Kognita did not verify the approval');
    const refs = { decisionId: record.decisionId, evidenceId: record.evidenceId, citations: record.citations, approvalId: record.approvalId, outcome: 'ALLOW' };
    await this.checkpointStore.claimResuming(checkpointId);
    let closed = false; let settled = false;
    const close = async () => { if (closed) return; await this.checkpointStore.markResumed(checkpointId, { decisionId: refs.decisionId, evidenceId: refs.evidenceId }); closed = true; };
    try { const result = await this.execute(parent, child, lineage, runId, refs, credential, workloadToken, restricted, close); settled = true; if (!closed) await close(); return result; }
    catch (error) { if (!closed && !settled) { if (error.delegationRetryUnsafe) await close(); else await this.checkpointStore.releaseResuming(checkpointId); } throw error; }
  }
  restrictedDispatcher(child) {
    const source = this.runtime;
    const restricted = new GovernedToolDispatcher({ proxyUrl: source.dispatcher.url, timeoutMs: source.dispatcher.timeoutMs });
    for (const name of child.allowedTools) {
      const original = source.dispatcher.handlers.get(name);
      let entry = original;
      if (!entry) throw new Error('Child tool is not registered');
      if (entry.bindingType !== 'remote' && entry.profileHash !== child.profileHash && entry.rebind) entry = entry.rebind(child.sandboxProfile);
      if (!entry || (entry.bindingType !== 'remote' && entry.profileHash !== child.profileHash)) throw new Error('Child tool sandbox profile mismatch');
      const requiredPermissions = [...new Set([...(original.requiredPermissions ?? []), ...(entry.requiredPermissions ?? [])])];
      const requiredScopes = [...new Set([...(original.requiredScopes ?? []), ...(entry.requiredScopes ?? [])])];
      restricted.register(name, entry.handler, entry.profileHash, entry.validate, entry.normalize, { ...(entry.bindingType ? { bindingType: entry.bindingType } : {}), ...(entry.rebind ? { rebind: entry.rebind } : {}), ...(requiredPermissions.length ? { requiredPermissions } : {}), ...(requiredScopes.length ? { requiredScopes } : {}) });
    }
    return restricted;
  }
  childRuntime(child, restricted = this.restrictedDispatcher(child)) {
    const source = this.runtime;
    if (source.dispatcher.releaseRun) restricted.releaseRun = runId => source.dispatcher.releaseRun(runId);
    const runtime = new GovernedRuntime({ manifest: { ...source.manifest, agentId: child.agentId, stepCap: Math.min(source.manifest.stepCap, child.maxSteps) }, gateway: source.gateway, dispatcher: restricted, events: source.events, skillRegistry: source.skillRegistry, checkpointStore: this.checkpointStore ?? source.checkpointStore, approvalAdapter: source.approvalAdapter });
    this.runtimes.push(runtime);
    return runtime;
  }
  async resumeChild({ checkpointId, childWorkloadToken, childTokenExpiresAt, approvalId, approval }) {
    if (!this.checkpointStore) throw new Error('Checkpoint store required');
    token({ workloadToken: childWorkloadToken, tokenExpiresAt: childTokenExpiresAt });
    const record = await this.checkpointStore.get(checkpointId);
    if (record?.resumePayload?.kind === 'skill' || record?.toolName === 'skill.activate') {
      const continuation = record.resumePayload?.continuation; const context = record.resumePayload?.context;
      if (!context?.lineage || !this.#ownsLineage(context.lineage) || !continuation?.sandboxProfile || !Array.isArray(continuation.allowedTools)) throw new Error('Invalid child checkpoint');
      if (!approvalId || String(approvalId) !== String(record.approvalId)) throw new Error('Approval ID mismatch');
      validateProfile(continuation.sandboxProfile, continuation.profileHash);
      const runtime = this.childRuntime({ agentId: record.agentId, maxSteps: continuation.maxSteps ?? this.runtime.manifest.stepCap, allowedTools: continuation.allowedTools, sandboxProfile: continuation.sandboxProfile, profileHash: continuation.profileHash });
      try { return await runtime.resumeSkill(checkpointId, approval, { workloadToken: childWorkloadToken }); }
      finally { this.#releaseRuntime(runtime); }
    }
    const state = record?.resumePayload?.state;
    if (!state?.context?.lineage || !this.#ownsLineage(state.context.lineage) || !state.sandboxProfile || !Array.isArray(state.allowedTools) || record.agentId !== state.context.agentId || state.context.useCase !== this.runtime.manifest.useCase || !Number.isSafeInteger(state.maxSteps) || state.maxSteps < 1 || state.maxSteps > this.runtime.manifest.stepCap || state.maxSteps > this.hardStepCeiling) throw new Error('Invalid child checkpoint');
    if (!approvalId || String(approvalId) !== String(record.approvalId)) throw new Error('Approval ID mismatch');
    validateProfile(state.sandboxProfile, state.context.profileHash);
    const child = { agentId: record.agentId, maxSteps: state.maxSteps, allowedTools: state.allowedTools, sandboxProfile: state.sandboxProfile, profileHash: state.context.profileHash };
    const runtime = this.childRuntime(child);
    try { return await runtime.resumeFromCheckpoint(checkpointId, approval, { workloadToken: childWorkloadToken }); }
    finally { this.#releaseRuntime(runtime); }
  }
  #ownsLineage(lineage) {
    return lineage?.rootAgentId === this.runtime.manifest.agentId || lineage?.parentAgentId === this.runtime.manifest.agentId;
  }
  #releaseRuntime(runtime) {
    this.runtimes = this.runtimes.filter(item => item !== runtime);
  }
  async execute(parent, child, lineage, runId, refs, credential, parentCredential, restricted, beforeTool) {
    const runtime = this.childRuntime(child, restricted);
    if (beforeTool) { runtime.toolGuards = new Map([[runId, beforeTool]]); runtime.suspensionGuards = new Map([[runId, beforeTool]]); }
    let settled = false;
    try {
      const result = await runtime.run({ messages: child.messages, model: child.model, tools: child.tools, skill: child.skill, runId, sessionId: randomUUID(), workloadToken: credential, lineage, rootRunId: lineage.rootRunId, delegationDepth: lineage.delegationDepth, purpose: parent.purpose, subject: parent.subject, principalId: parent.principalId, location: parent.location, allowedTools: child.allowedTools, scopes: child.scopes, entitlements: child.entitlements, permissions: child.permissions, maxSteps: child.maxSteps, profileHash: child.profileHash, sandboxProfile: child.sandboxProfile, decisionId: refs.decisionId, evidenceId: refs.evidenceId });
      if (result.status !== 'suspended') this.#settleReservation(parent.runId, child.maxSteps, runtime.lastRunRemaining ?? child.maxSteps);
      settled = true;
      const output = result.status === 'suspended' ? { status: 'suspended', checkpointId: result.checkpoint?.checkpointId ?? result.checkpointId, approvalId: result.checkpoint?.pending?.approvalId ?? result.approvalId, decisionId: result.decisionId, evidenceId: result.evidenceId, expiresAt: result.checkpoint?.pending?.expiresAt ?? result.expiresAt, runId, lineage, result } : { status: 'delegated', runId, lineage, ...refs, result };
      return scrub(scrub(output, credential), parentCredential);
    } catch (error) {
      if (!settled && beforeTool) {
        const used = Math.max(0, child.maxSteps - (runtime.lastRunRemaining ?? child.maxSteps));
        if (used) {
          const handle = this.getActiveRunHandle(parent.runId);
          try { if (!handle) throw new Error('Parent is no longer active'); handle.reserveSteps(used); handle.noteReservedUse(used); }
          catch { error.delegationRetryUnsafe = true; }
        }
      } else if (!settled) this.#settleReservation(parent.runId, child.maxSteps, runtime.lastRunRemaining ?? child.maxSteps);
      throw error;
    } finally { this.#releaseRuntime(runtime); }
  }
  releaseReservation(record) {
    const payload = record?.resumePayload;
    if (record?.kind !== 'delegation' || !payload?.reservedSteps) return;
    const handle = this.getActiveRunHandle(record.runId);
    try { handle?.releaseSteps(payload.reservedSteps); } catch { /* reservation is no longer owned by this run */ }
  }
  #settleReservation(parentRunId, reserved, remaining) {
    const parentHandle = this.getActiveRunHandle(parentRunId);
    if (!parentHandle) return;
    const unused = Math.max(0, Math.min(reserved, Number.isSafeInteger(remaining) ? remaining : 0));
    const used = Math.max(0, reserved - unused);
    try {
      if (used) parentHandle.noteReservedUse?.(used);
      if (unused) parentHandle.releaseSteps(unused);
    } catch { /* a resumed parent handle does not own the earlier reservation */ }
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
