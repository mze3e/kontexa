import { GovernedRuntime } from './runtime.js';
import { ToolDispatcher, argumentsHash } from './dispatcher.js';
import { randomUUID } from 'node:crypto';
import { relative, isAbsolute } from 'node:path';
import { createEnvironmentProfile } from './sandbox.js';
import { checkApprovals, checkStores, keepApprovals, decide, freeze, localToken, required, sameMode, scrub, subset, token } from './step5-common.js';
import { approvalCloser, withSpentSteps } from './checkpoints.js';
import { outcomeToBoundary } from './evolve.js';
export class DelegationRunner {
  constructor({ dispatcher, runtime, checkpointStore, approvalAdapter, maxDelegationDepth = 2, hardStepCeiling = 100 }) { if (!(dispatcher instanceof ToolDispatcher) || !(runtime instanceof GovernedRuntime) || !Number.isSafeInteger(maxDelegationDepth) || maxDelegationDepth < 1 || !Number.isSafeInteger(hardStepCeiling) || hardStepCeiling < 1) throw new TypeError('Invalid delegation configuration'); sameMode(runtime, dispatcher); Object.assign(this, { dispatcher, runtime, checkpointStore: checkpointStore ?? runtime.checkpointStore, approvalAdapter: checkApprovals(runtime.mode, runtime.dispatcher.approvals, approvalAdapter ?? runtime.approvalAdapter), maxDelegationDepth, hardStepCeiling, runtimes: [runtime] }); checkStores(runtime.mode, this.checkpointStore, this.approvalAdapter); keepApprovals(this, runtime.mode); runtime.settledReservations ??= new Map(); runtime.resumingChildren ??= new Map(); }
  getActiveRunHandle(runId) { for (const runtime of this.runtimes) { const handle = runtime.getActiveRunHandle(runId); if (handle) return handle; } }
  ownerRuntime(handle) { return this.runtimes.find(runtime => runtime.getActiveRunHandle(handle.runId) === handle); }
  async delegate({ parentHandle, parent: suppliedParent, child, workloadToken, tokenExpiresAt, childWorkloadToken, childTokenExpiresAt }) {
    const handle = parentHandle ?? suppliedParent;
    if (!handle || !this.ownerRuntime(handle)) throw new Error('Active parent handle required');
    const parentCredential = handle.workloadToken; const snapshot = Object.fromEntries(Object.entries(handle).filter(([, value]) => typeof value !== 'function'));
    const parent = freeze(structuredClone(snapshot)); child = freeze(structuredClone(child));
    if (this.runtime.mode === 'local') { workloadToken ??= parentCredential; childWorkloadToken = localToken('local', childWorkloadToken); }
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
    const runId = randomUUID(); handle.reserveSteps(child.maxSteps, runId); const lineage = freeze({ parentRunId: parent.runId, parentSessionId: parent.sessionId, parentAgentId: parent.agentId, parentDecisionId: parent.decisionId, parentEvidenceId: parent.evidenceId, delegationDepth: depth + 1, rootRunId: parent.rootRunId ?? parent.runId, rootAgentId: parent.lineage?.rootAgentId ?? parent.agentId });
    // The parent may have suspended while Kognita was deciding, so return the steps through its reservation.
    const release = () => this.#settleReservation(parent.runId, runId, child.maxSteps);
    let refs;
    try { refs = await this.decide(parent, child, lineage, runId, workloadToken, tokenExpiresAt); }
    catch (error) { release(); throw error; }
    if (refs.outcome === 'HUMAN_APPROVAL') {
      if (!this.checkpointStore || !refs.approvalId) { release(); throw new Error('Checkpoint store and approval ID required'); }
      const checkpointId = randomUUID(); const now = new Date().toISOString();
      const toolArgs = this.decisionArgs(child, lineage, runId);
      try { await this.checkpointStore.save({ kind: 'delegation', checkpointId, runId: parent.runId, sessionId: parent.sessionId, agentId: parent.agentId, toolName: 'agent.delegate', toolArgs, argumentsHash: argumentsHash(toolArgs), approvalId: refs.approvalId, decisionId: refs.decisionId, evidenceId: refs.evidenceId, citations: refs.citations, evolveLevel: this.runtime.manifest.authorityLevel, evolveWording: refs.evolveBoundary, expiresAt: refs.expiresAt ?? null, status: 'pending', createdAt: now, updatedAt: now, resumePayload: { kind: 'delegation', parent, child, lineage, runId, reservedSteps: child.maxSteps } }); }
      catch (error) { if (await this.#neverSaved(checkpointId)) release(); throw error; }
      return { status: 'suspended', checkpointId, ...refs, lineage };
    }
    if (refs.outcome !== 'ALLOW') { release(); return { status: 'blocked', ...refs, lineage }; }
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
    workloadToken = localToken(this.runtime.mode, workloadToken); childWorkloadToken = localToken(this.runtime.mode, childWorkloadToken);
    const record = await this.checkpointStore.get(checkpointId);
    if (!record || record.kind !== 'delegation' || !['pending', 'approved'].includes(record.status)) throw new Error('Checkpoint is not pending');
    if (record.expiresAt && (!Number.isFinite(Date.parse(record.expiresAt)) || Date.parse(record.expiresAt) <= Date.now())) { this.releaseReservation(withSpentSteps(record, await this.checkpointStore.markClosed(checkpointId, 'expired', {}))); throw new Error('Checkpoint expired'); }
    if (!approvalId || String(approvalId) !== String(record.approvalId)) throw new Error('Approval ID mismatch');
    const { parent, child: approvedChild, lineage, runId, spentSteps = 0 } = record.resumePayload ?? record;
    if (!Number.isSafeInteger(spentSteps) || spentSteps < 0) throw new Error('Child step cap exceeded');
    const child = spentSteps ? { ...approvedChild, maxSteps: approvedChild.maxSteps - spentSteps } : approvedChild;
    if ((parent.agentId !== this.runtime.manifest.agentId && lineage?.rootAgentId !== this.runtime.manifest.agentId) || parent.useCase !== this.runtime.manifest.useCase) throw new Error('Checkpoint does not match runtime');
    const credential = childWorkloadToken;
    if (!childWorkloadToken || childWorkloadToken === workloadToken) throw new Error('Distinct child workload token required');
    token({ workloadToken, tokenExpiresAt }); token({ workloadToken: credential, tokenExpiresAt: childTokenExpiresAt });
    const restricted = this.restrictedDispatcher(child);
    const context = { runId: parent.runId, sessionId: parent.sessionId, agentId: parent.agentId, purpose: parent.purpose, subject: parent.subject, workloadToken };
    const verified = await this.approvalAdapter.verify({ approvalId: record.approvalId, approval, decisionId: record.decisionId, evidenceId: record.evidenceId, runId: record.runId, agentId: record.agentId, toolName: record.toolName, argumentsHash: record.argumentsHash }, context);
    if (['denied', 'expired', 'cancelled'].includes(verified.status)) { this.releaseReservation(withSpentSteps(record, await this.checkpointStore.markClosed(checkpointId, verified.status, {}))); throw new Error(`Approval ${verified.status}`); }
    if (verified.approved !== true || typeof verified.approver !== 'string' || !verified.approver.trim() || String(verified.approvalId) !== String(record.approvalId) || verified.argumentsHash !== record.argumentsHash) throw new Error('Kognita did not verify the approval');
    const refs = { decisionId: record.decisionId, evidenceId: record.evidenceId, citations: record.citations, approvalId: record.approvalId, outcome: 'ALLOW', evolveBoundary: outcomeToBoundary('ALLOW') };
    const claimed = withSpentSteps(record, await this.checkpointStore.claimResuming(checkpointId));
    // Another attempt failed while Kognita verified this one, so this one would run on steps that are already used.
    if ((claimed.resumePayload?.spentSteps ?? 0) !== spentSteps) {
      if ((await this.checkpointStore.releaseResuming(checkpointId))?.status === 'expired') this.releaseReservation(claimed);
      throw new Error('Checkpoint state conflict');
    }
    const close = approvalCloser(this.checkpointStore, checkpointId, { decisionId: refs.decisionId, evidenceId: refs.evidenceId });
    // A resuming delegation is already exclusively claimed. Crash recovery
    // closes that claim, so defer final settlement until the proxy replies.
    // Track whether the mounted write may have reached the proxy. It is
    // cleared only by a confirmed refusal or a hold that replaces this
    // approval; otherwise a retry could send the write again.
    let mountedSent = false;
    close.reserveMounted = async () => { mountedSent = true; };
    close.releaseMounted = async () => { mountedSent = false; };
    close.mountedSent = () => mountedSent;
    let settled = false;
    try { const result = await this.execute(parent, child, lineage, runId, refs, credential, workloadToken, restricted, close); settled = true; await close(); return result; }
    catch (error) {
      if (!settled && !close.isClosed()) {
        // An outstanding reservation means the write may already have been sent, so this
        // approval must not reopen. A failed close here leaves it in `resuming`, where only
        // recoverResuming can close it.
        if (error.delegationRetryUnsafe || mountedSent) await close();
        else if ((await this.checkpointStore.get(checkpointId))?.status === 'resuming') {
          const used = spentSteps + (error.delegationSpentSteps ?? 0);
          const released = await this.checkpointStore.releaseResuming(checkpointId, error.delegationSpentSteps ? { spentSteps: used } : undefined);
          // The approval expired during the attempt, so no retry can use what is left of its reservation.
          if (released?.status === 'expired') this.releaseReservation({ ...record, resumePayload: { ...record.resumePayload, spentSteps: used } });
        }
      }
      throw error;
    }
  }
  async #neverSaved(checkpointId) { try { return !(await this.checkpointStore.get(checkpointId)); } catch { return false; } }
  restrictedDispatcher(child) {
    const source = this.runtime;
    const restricted = source.dispatcher.fork();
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
    runtime.settledReservations = source.settledReservations;
    this.runtimes.push(runtime);
    return runtime;
  }
  async resumeChild({ checkpointId, childWorkloadToken, childTokenExpiresAt, approvalId, approval }) {
    if (!this.checkpointStore) throw new Error('Checkpoint store required');
    childWorkloadToken = localToken(this.runtime.mode, childWorkloadToken);
    token({ workloadToken: childWorkloadToken, tokenExpiresAt: childTokenExpiresAt });
    const record = await this.checkpointStore.get(checkpointId);
    // Hold the child's run ID before the next await. A second live handle for the same run would carry its saved
    // budget, so a delegation charged to it would be missing from the run that continues.
    const resuming = this.runtime.resumingChildren; const childRunId = record?.runId;
    if (childRunId && resuming.has(childRunId)) throw new Error('Run already active');
    const own = Symbol('hold'); if (childRunId) resuming.set(childRunId, own);
    // Released early when the child has saved its next approval, which may be used while this resume is still returning.
    const releaseHold = () => { if (resuming.get(childRunId) === own) resuming.delete(childRunId); };
    try { return await this.#resumeChildRecord(record, { checkpointId, childWorkloadToken, approvalId, approval, releaseHold }); } finally { releaseHold(); }
  }
  async #resumeChildRecord(record, { checkpointId, childWorkloadToken, approvalId, approval, releaseHold }) {
    if (record?.resumePayload?.kind === 'skill' || record?.toolName === 'skill.activate') {
      const continuation = record.resumePayload?.continuation; const context = record.resumePayload?.context;
      if (!context?.lineage || !this.#ownsLineage(context.lineage) || !continuation?.sandboxProfile || !Array.isArray(continuation.allowedTools)) throw new Error('Invalid child checkpoint');
      if (!approvalId || String(approvalId) !== String(record.approvalId)) throw new Error('Approval ID mismatch');
      validateProfile(continuation.sandboxProfile, continuation.profileHash);
      const runtime = this.childRuntime({ agentId: record.agentId, maxSteps: continuation.maxSteps ?? this.runtime.manifest.stepCap, allowedTools: continuation.allowedTools, sandboxProfile: continuation.sandboxProfile, profileHash: continuation.profileHash });
      runtime.releaseHold = releaseHold;
      return this.#settleChild(runtime, record, () => runtime.resumeSkill(checkpointId, approval, { workloadToken: childWorkloadToken }));
    }
    const state = record?.resumePayload?.state;
    if (!state?.context?.lineage || !this.#ownsLineage(state.context.lineage) || !state.sandboxProfile || !Array.isArray(state.allowedTools) || record.agentId !== state.context.agentId || state.context.useCase !== this.runtime.manifest.useCase || !Number.isSafeInteger(state.maxSteps) || state.maxSteps < 1 || state.maxSteps > this.runtime.manifest.stepCap || state.maxSteps > this.hardStepCeiling) throw new Error('Invalid child checkpoint');
    if (!approvalId || String(approvalId) !== String(record.approvalId)) throw new Error('Approval ID mismatch');
    validateProfile(state.sandboxProfile, state.context.profileHash);
    const child = { agentId: record.agentId, maxSteps: state.maxSteps, allowedTools: state.allowedTools, sandboxProfile: state.sandboxProfile, profileHash: state.context.profileHash };
    const runtime = this.childRuntime(child); runtime.releaseHold = releaseHold;
    return this.#settleChild(runtime, record, () => runtime.resumeFromCheckpoint(checkpointId, approval, { workloadToken: childWorkloadToken }));
  }
  // A child keeps its reservation while any approval of its own can still continue it.
  async #settleChild(runtime, record, resume) {
    const settle = current => { const { parentRunId, childRunId, saved } = reservationOf(withSpentSteps(record, current)); this.#settleReservation(parentRunId, childRunId, runtime.lastRunRemaining ?? saved); };
    try { const result = await resume(); if (result.status !== 'suspended') settle(); return result; }
    catch (error) {
      const current = await this.checkpointStore.get(record.checkpointId).catch(() => null);
      // If another request claimed this approval, that one is running the child and settles it.
      const ended = current && (current.status === 'resumed' ? runtime.claimedCheckpointId === record.checkpointId : !['pending', 'approved', 'resuming'].includes(current.status));
      if (ended && !await this.#continues(runtime)) settle(current);
      throw error;
    } finally { this.#releaseRuntime(runtime); }
  }
  // A store can save a child's next approval and still report an error. That approval can continue the child, or is
  // already in use, so the child's steps stay reserved, and whoever uses or closes it settles them. If the store cannot
  // be read, they stay reserved too: the parent gets fewer, never more.
  async #continues(runtime) { return runtime.nextApprovalId !== undefined && !await this.#neverSaved(runtime.nextApprovalId); }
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
      if (result.status !== 'suspended') this.#settleReservation(parent.runId, runId, runtime.lastRunRemaining ?? child.maxSteps);
      settled = true;
      const output = result.status === 'suspended' ? { status: 'suspended', checkpointId: result.checkpoint?.checkpointId ?? result.checkpointId, approvalId: result.checkpoint?.pending?.approvalId ?? result.approvalId, decisionId: result.decisionId, evidenceId: result.evidenceId, citations: result.citations, outcome: 'HUMAN_APPROVAL', evolveBoundary: outcomeToBoundary('HUMAN_APPROVAL'), expiresAt: result.checkpoint?.pending?.expiresAt ?? result.expiresAt, runId, lineage, result } : { status: 'delegated', runId, lineage, ...refs, result };
      return scrub(scrub(output, credential), parentCredential);
    } catch (error) {
      const left = runtime.lastRunRemaining ?? child.maxSteps;
      const settle = async () => { if (!await this.#continues(runtime)) this.#settleReservation(parent.runId, runId, left); };
      if (!settled && beforeTool && !beforeTool.isClosed?.() && !beforeTool.mountedSent?.()) {
        // The approval reopens and its reservation funds the retry, so charge this attempt on top of it.
        const used = Math.max(0, child.maxSteps - left);
        if (used) {
          const handle = this.getActiveRunHandle(parent.runId); const attempt = randomUUID();
          // Saving the child's own approval failed after the parent ended: retry inside what is left of the reservation.
          if (!handle && left && beforeTool.handoffFailed?.()) error.delegationSpentSteps = used;
          else try { if (!handle) throw new Error('Parent is no longer active'); handle.reserveSteps(used, attempt); handle.noteReservedUse(used, attempt); }
          catch { error.delegationRetryUnsafe = true; await settle(); }
        }
      } else if (!settled) await settle();
      throw error;
    } finally { this.#releaseRuntime(runtime); }
  }
  // Called when an approval closes without running: returns what that child, and only that child, still holds.
  releaseReservation(record) {
    const { parentRunId, childRunId, saved } = reservationOf(record);
    if (parentRunId && childRunId) this.#settleReservation(parentRunId, childRunId, saved);
  }
  // Refunds the steps the child left unused. If the parent is suspended, the result is kept in this process
  // and applied when the parent resumes; if it is lost, the parent keeps fewer steps, never more.
  #settleReservation(parentRunId, childRunId, remaining) {
    const left = Number.isSafeInteger(remaining) ? Math.max(0, remaining) : 0;
    const handle = this.getActiveRunHandle(parentRunId);
    if (!handle) {
      const settled = this.runtime.settledReservations; settled.set(childRunId, left);
      if (settled.size > 1000) settled.delete(settled.keys().next().value);
      return;
    }
    const held = handle.reservedSteps(childRunId); const refund = Math.min(held, left);
    if (held > refund) handle.noteReservedUse(held - refund, childRunId);
    if (refund) handle.releaseSteps(refund, childRunId);
  }
}
function reservationOf(record) {
  const payload = record?.resumePayload;
  // Failed attempts already used these steps, so they are never refunded.
  const unspent = steps => Number.isSafeInteger(steps) ? Math.max(0, steps - (payload.spentSteps ?? 0)) : undefined;
  if (record?.kind === 'delegation') return { parentRunId: record.runId, childRunId: payload?.runId, saved: unspent(payload?.reservedSteps) };
  const lineage = payload?.context?.lineage ?? payload?.state?.context?.lineage;
  return { parentRunId: lineage?.parentRunId, childRunId: record?.runId, saved: payload?.state?.remainingSteps ?? unspent(payload?.continuation?.maxSteps) };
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
