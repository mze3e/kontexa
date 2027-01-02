import { checkCredentials, checkIsolation } from './connected-preflight.js';
import { randomUUID, createHash } from 'node:crypto';
import { rejectCredentials, references, redactBearer, visible } from './common.js';
import { validateManifest } from './evolve.js';
import { argumentsHash, ToolDispatcher, KognitaMcpDispatcher } from './dispatcher.js';
import { mountedCall, checkMountedIdentity } from './kognos.js';
import { ModelClient, ModelHold, KognitaGatewayClient } from './gateway.js';
import { EventStream, createEvent } from './agui.js';
import { GatewayApprovalAdapter } from './approvals.js';
import { SkillRegistry } from './skills.js';
import { approvalCloser, withSpentSteps } from './checkpoints.js';
import { scrub, freeze, localToken, checkApprovals, checkStores } from './step5-common.js';
const modelStep = 'kognita.model_call';
const modelRequest = state => ({ model: state.model, messages: state.messages,
  ...(state.tools === undefined ? {} : { tools: state.tools }) });
const modelBinding = state => ({ digest: argumentsHash(JSON.parse(JSON.stringify(modelRequest(state)))) });
// The proxy decides and runs these calls. A retry is the exact call again, never a local authorization.
const proxied = (dispatcher, handler, toolName) => dispatcher instanceof KognitaMcpDispatcher || Boolean(mountedCall(handler, toolName));
const durableResume = Symbol('durableResume');
const activatedSkill = Symbol('activatedSkill');
const activeRuns = new WeakMap();
const reservedRuns = new WeakMap();
const suspendingHandles = new WeakSet();
// Handles of resumes that have not claimed their approval yet, with the step that applies late settlements on claim.
const unclaimedHandles = new WeakMap();
const usable = handle => !suspendingHandles.has(handle) && !unclaimedHandles.has(handle);
export class GovernedRuntime {
  #usedApprovals = new Set();
  constructor(config) {
    rejectCredentials(Object.fromEntries(Object.entries(config ?? {}).filter(([key]) => !['gateway', 'dispatcher', 'events', 'hooks', 'checkpointStore', 'approvalAdapter'].includes(key))));
    validateManifest(config?.manifest);
    if (!(config.gateway instanceof ModelClient) || !(config.dispatcher instanceof ToolDispatcher)) throw new TypeError('Model and tool connections are required');
    const mode = config.dispatcher.mode;
    checkMountedIdentity(config.dispatcher, config.gateway instanceof KognitaGatewayClient ? config.gateway : null);
    if (config.dispatcher instanceof KognitaMcpDispatcher && (!(config.gateway instanceof KognitaGatewayClient) || !config.gateway.matchesDelegation(config.dispatcher.delegationId))) throw new TypeError("MCP and model delegation must match");
    if (config.gateway.mode !== mode || !['kognita', 'local'].includes(mode)) throw new TypeError('Model and tool calls must both go through Kognita, or neither');
    const approvals = config.approvalAdapter ?? (mode === 'local' ? config.dispatcher.approvals : new GatewayApprovalAdapter(config.gateway));
    checkApprovals(mode, config.dispatcher.approvals, approvals);
    checkStores(mode, config.checkpointStore, approvals);
    if (config.gateway instanceof KognitaGatewayClient && config.gateway.delegated) checkCredentials();
    if (config.dispatcher instanceof KognitaMcpDispatcher) checkIsolation(config.gateway.url, config.dispatcher.endpoint);
    // Fixed here, so a run cannot move from Kognita to a direct connection.
    for (const [key, value] of Object.entries({ mode, gateway: config.gateway, dispatcher: config.dispatcher })) Object.defineProperty(this, key, { value, enumerable: true });
    let adapter = approvals;
    Object.defineProperty(this, 'approvalAdapter', { enumerable: true, get: () => adapter, set: value => { adapter = checkApprovals(mode, config.dispatcher.approvals, value); } });
    activeRuns.set(this, new Map()); reservedRuns.set(this, new Map());
    this.skillRegistry = config.skillRegistry; this.manifest = { ...config.manifest };
    this.checkpointStore = config.checkpointStore;
    this.events = config.events ?? new EventStream();
    if (config.hooks?.onEvent) this.events.subscribe(config.hooks.onEvent);
  }
  // A run that is saving its suspended state, or has not claimed its approval, has no usable handle: steps charged to
  // it now would not be saved.
  getActiveRunHandle(runId) { const handle = activeRuns.get(this).get(runId); return handle && usable(handle) ? handle : undefined; }
  emit(type, fields) { const lineage = this.lineages?.get(fields.runId); const skill = this.activeSkills?.get(fields.runId); const pin = skill ? { name: skill.name, version: skill.version, sha256: skill.sha256, decisionId: skill.decisionId, evidenceId: skill.evidenceId, citations: skill.citations } : undefined; const event = createEvent(type, scrub({ ...(this.mode === 'local' ? localFields(fields) : fields), ...(lineage ? { lineage: this.mode === 'local' ? localLineage(lineage) : lineage } : {}), ...(pin ? { skill: this.mode === 'local' ? localFields(pin) : pin } : {}), ...(this.mode === 'local' || type === 'RUN_STARTED' ? { mode: this.mode } : {}) }, this.credentials?.get(fields.runId)));  this.events.emit(event); return event; }
  async run(input = {}) {
    checkMountedIdentity(this.dispatcher, this.gateway instanceof KognitaGatewayClient ? this.gateway : null);
    if (this.gateway instanceof KognitaGatewayClient && this.gateway.delegated) checkCredentials();
    if (this.dispatcher instanceof KognitaMcpDispatcher) checkIsolation(this.gateway.url, this.dispatcher.endpoint);
    const safe = input && typeof input === 'object' ? { messages: input.messages, model: input.model, tools: input.tools, sessionId: input.sessionId, runId: input.runId, workloadToken: input.workloadToken, purpose: input.purpose, subject: input.subject, location: input.location, principalId: input.principalId, lineage: input.lineage, allowedTools: input.allowedTools, maxSteps: input.maxSteps, skill: input.skill, scopes: input.scopes, entitlements: input.entitlements, permissions: input.permissions, profileHash: input.profileHash, sandboxProfile: input.sandboxProfile, decisionId: input.decisionId, evidenceId: input.evidenceId, delegationDepth: input.delegationDepth, rootRunId: input.rootRunId } : {};
    if (safe.runId === undefined && this.gateway instanceof KognitaGatewayClient && this.gateway.delegated) {
      safe.runId = await this.gateway.openRun({ agentId: this.manifest.agentId, principalId: safe.principalId,
        workloadToken: safe.workloadToken, purpose: safe.purpose });
    }
    return this.#executeRun(safe);
  }
  async #executeRun({ messages, model, tools, sessionId = randomUUID(), runId = randomUUID(), workloadToken, purpose, subject, location, principalId, lineage, allowedTools, maxSteps, skill, scopes, entitlements, permissions, profileHash, sandboxProfile, decisionId, evidenceId, delegationDepth, rootRunId } = {}, resumedActivation, releaseHold) {
    if (!Array.isArray(messages) || typeof model !== 'string' || !model) throw new TypeError('Messages and model are required');
    workloadToken = localToken(this.mode, workloadToken);
    if (!resumedActivation && (reservedRuns.get(this).has(runId) || activeRuns.get(this).has(runId))) throw new Error('Run already active');
    if (maxSteps !== undefined && (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > this.manifest.stepCap)) throw new TypeError('Invalid run step cap');
    if (allowedTools !== undefined && (!Array.isArray(allowedTools) || allowedTools.some(x => typeof x !== 'string'))) throw new TypeError('Invalid allowed tools');
    let activeSkill;
    if (skill) {
      if (!(this.skillRegistry instanceof SkillRegistry)) throw new Error('Skill registry required');
      if (typeof skill.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(skill.sha256)) throw new Error('Skill hash required');
      const handoff = this.suspensionGuards?.get(runId); // a parent approval hands over to this skill approval in one write
      const activated = resumedActivation?.status === 'activated' ? resumedActivation : await this.skillRegistry.activate({ name: skill.name, version: skill.version, sha256: skill.sha256, context: { runId, sessionId, agentId: this.manifest.agentId, useCase: this.manifest.useCase, workloadToken, purpose, subject, location, principalId, scopes: scopes ?? [], entitlements: entitlements ?? [], ...(lineage ? { lineage } : {}) }, allowedTools: allowedTools ?? [...this.dispatcher.handlers.keys()], dispatcher: this.dispatcher, checkpointStore: this.checkpointStore && { save: record => this.#saveNext({ ...record, evolveLevel: this.manifest.authorityLevel }, handoff) }, continuation: { messages, model, tools, sessionId, runId, purpose, subject, location, principalId, lineage, allowedTools, maxSteps, scopes, entitlements, permissions, profileHash, sandboxProfile, decisionId, evidenceId, delegationDepth, rootRunId } });
      if (activated.status === 'suspended') return activated;
      if (activated.status !== 'activated') throw new Error('Skill activation not allowed');
      activeSkill = { name: activated.skill.name, version: activated.skill.version, sha256: activated.skill.sha256, instructions: activated.skill.instructions, decisionId: activated.decisionId, evidenceId: activated.evidenceId, citations: activated.citations };
      messages = [{ role: 'system', content: activated.skill.instructions }, ...messages];
      allowedTools = activated.skill.declaredTools.filter(name => this.dispatcher.handlers.has(name) && (!allowedTools || allowedTools.includes(name)));
      for (const [current, declared] of [[scopes, activated.skill.declaredPermissions.scopes], [entitlements, activated.skill.declaredPermissions.entitlements]]) if (current && declared.some(value => !current.includes(value))) throw new Error('Skill exceeds run authority');
      scopes = activated.skill.declaredPermissions.scopes; entitlements = activated.skill.declaredPermissions.entitlements;
    }
    if (allowedTools) { const allowed = new Set(allowedTools.filter(name => this.dispatcher.handlers.has(name))); allowedTools = [...allowed]; if (tools !== undefined) tools = tools.filter(tool => allowed.has(tool?.function?.name)); }
    const state = { maxSteps: maxSteps ?? this.manifest.stepCap, allowedTools: allowedTools === undefined ? undefined : [...allowedTools], messages: structuredClone(messages), model, ...(tools === undefined ? {} : { tools: structuredClone(tools) }), context: { runId, sessionId, agentId: this.manifest.agentId, useCase: this.manifest.useCase, ...(workloadToken ? { workloadToken } : {}), ...(purpose ? { purpose } : {}), ...(subject ? { subject } : {}), ...(location ? { location } : {}), ...(principalId ? { principalId } : {}), ...(profileHash ? { profileHash } : {}), ...(lineage ? { lineage: Object.freeze(structuredClone(lineage)) } : {}), ...(rootRunId || lineage?.rootRunId ? { rootRunId: rootRunId ?? lineage.rootRunId } : {}), ...(activeSkill ? { skill: activeSkill } : {}), ...(scopes ? { scopes: [...scopes] } : {}), ...(entitlements ? { entitlements: [...entitlements] } : {}) }, steps: 0 };
    if (releaseHold) state.releaseHold = releaseHold;
    if (sandboxProfile) state.sandboxProfile = structuredClone(sandboxProfile);
    if (permissions !== undefined) { if (!Array.isArray(permissions) || permissions.some(value => typeof value !== 'string')) throw new TypeError('Invalid permissions'); state.context.permissions = [...permissions]; }
    this.registerRun(state, { sandboxProfile, decisionId, evidenceId, delegationDepth, rootRunId });
    if (workloadToken) { this.credentials ??= new Map(); this.credentials.set(runId, workloadToken); }
    if (activeSkill) { this.activeSkills ??= new Map(); this.activeSkills.set(runId, activeSkill); }
    if (lineage) { this.lineages ??= new Map(); this.lineages.set(runId, state.context.lineage); }
    try { this.emit('RUN_STARTED', { runId, sessionId, ...(lineage ? { lineage: state.context.lineage } : {}) }); const result = await this.loop(state); if (result?.status === 'suspended') this.suspendedRuns ??= new Set(), this.suspendedRuns.add(runId); return result; } finally { this.#finishRun(state, runId); }
  }
  // Holds a run ID, so that only one approval of the run is verified or resumed at a time. The hold ends early when
  // the run has saved its next approval, because that approval may be used while this resume is still returning.
  #hold(runId) {
    const reserved = reservedRuns.get(this); const own = Symbol('hold'); reserved.set(runId, own);
    return () => { if (reserved.get(runId) === own) reserved.delete(runId); };
  }
  // Remembers the approval that continues the run, because a store can save it and still report an error.
  async #saveNext(record, guard) { this.nextApprovalId = record.checkpointId; return guard ? guard(record) : this.checkpointStore.save(record); }
  registerRun(state, extra = {}) {
    const runs = activeRuns.get(this); const id = state.context.runId;
    if (runs.has(id)) throw new Error('Run already active');
    let remaining = Number.isSafeInteger(state.remainingSteps) ? state.remainingSteps : Math.max(0, state.maxSteps - state.steps);
    state.remainingSteps = remaining;
    // Reservations are keyed by child run and saved with the state, so each child settles only its own steps,
    // also after this run suspends and resumes. A cap lowered on resume absorbs refunds before they are credited.
    const reservations = new Map(Object.entries(state.reservations ?? {}).filter(([, count]) => Number.isSafeInteger(count) && count > 0));
    let deficit = Number.isSafeInteger(state.stepDeficit) ? Math.max(0, state.stepDeficit) : 0;
    const save = () => { state.remainingSteps = remaining; state.reservations = Object.fromEntries(reservations); state.stepDeficit = deficit; };
    const spend = (key, count, refund) => {
      const left = (reservations.get(key) ?? 0) - count; if (left > 0) reservations.set(key, left); else reservations.delete(key);
      if (refund) { const absorbed = Math.min(deficit, count); deficit -= absorbed; remaining = Math.min(state.maxSteps, remaining + count - absorbed); }
      save();
    };
    const applySettled = () => { for (const [key, count] of [...reservations]) { const left = this.settledReservations?.get(key); if (left !== undefined) { const refund = Math.min(left, count); if (count > refund) spend(key, count - refund, false); if (refund) spend(key, refund, true); } } };
    applySettled(); save();
    let credential = state.context.workloadToken;
    const { workloadToken: _workloadToken, ...publicContext } = state.context;
    const { unclaimed, ...publicExtra } = extra;
    const snapshot = freeze(structuredClone({ ...publicContext, allowedTools: state.allowedTools, sandboxProfile: extra.sandboxProfile ?? state.sandboxProfile, ...publicExtra }));
    let decisionId = extra.decisionId ?? state.context.decisionId, evidenceId = extra.evidenceId ?? state.context.evidenceId;
    const handle = { ...snapshot, get decisionId() { return decisionId; }, get evidenceId() { return evidenceId; }, get remainingSteps() { return remaining; }, consumeStep() {
      if (runs.get(id) !== handle || !usable(handle)) throw new Error('Run handle is not active');
      if (remaining < 1) throw new Error('Run step cap exceeded');
      remaining -= 1; save();
    }, reservedSteps(childRunId = '') { return reservations.get(childRunId) ?? 0;
    }, reserveSteps(count, childRunId = '') {
      if (runs.get(id) !== handle || !usable(handle)) throw new Error('Run handle is not active');
      if (!Number.isSafeInteger(count) || count < 1 || remaining < count) throw new Error('Child step cap exceeded');
      remaining -= count; reservations.set(childRunId, (reservations.get(childRunId) ?? 0) + count); save();
    }, noteReservedUse(count, childRunId = '') {
      if (runs.get(id) !== handle || !usable(handle)) throw new Error('Run handle is not active');
      if (!Number.isSafeInteger(count) || count < 0 || count > (reservations.get(childRunId) ?? 0)) throw new Error('Child step cap exceeded');
      spend(childRunId, count, false);
    }, releaseSteps(count, childRunId = '') {
      if (runs.get(id) !== handle || !usable(handle)) throw new Error('Run handle is not active');
      if (!Number.isSafeInteger(count) || count < 1 || count > (reservations.get(childRunId) ?? 0)) throw new Error('Child step cap exceeded');
      spend(childRunId, count, true);
    }, clearCredential() { credential = undefined; } };
    Object.defineProperty(handle, 'workloadToken', { get() { return credential; }, enumerable: false });
    Object.freeze(handle);
    state.updateReferences = refs => { decisionId = refs.decisionId; evidenceId = refs.evidenceId; state.context.decisionId = refs.decisionId; state.context.evidenceId = refs.evidenceId; };
    if (unclaimed) unclaimedHandles.set(handle, applySettled);
    runs.set(id, handle);
    return handle;
  }
  async resumeSkill(checkpointId, approval, options = {}) {
    if (!this.checkpointStore || !(this.skillRegistry instanceof SkillRegistry)) throw new Error('Skill checkpoint store is required');
    options = { ...options, workloadToken: localToken(this.mode, options.workloadToken) };
    const record = await this.checkpointStore.get(checkpointId);
    const context = record?.resumePayload?.context;
    if (!record || record.agentId !== this.manifest.agentId || context?.agentId !== this.manifest.agentId || context?.useCase !== this.manifest.useCase) throw new Error('Checkpoint does not match agent or use case');
    if (record.expiresAt && (!Number.isFinite(Date.parse(record.expiresAt)) || Date.parse(record.expiresAt) <= Date.now())) {
      await this.checkpointStore.markClosed(checkpointId, 'expired', {});
      this.dispatcher.releaseRun?.(record.runId);
      throw new Error('Checkpoint expired');
    }
    const continuation = record?.resumePayload?.continuation;
    const runId = continuation?.runId; const reserved = reservedRuns.get(this);
    // Hold the run ID before the first await, so an overlapping resume cannot replace or remove this run's guards.
    if (continuation && (activeRuns.get(this).has(runId) || reserved.has(runId))) throw new Error('Run already active');
    const release = continuation ? this.#hold(runId) : undefined;
    // A child's retries share its parent's reservation, so each one gets only the steps earlier attempts left.
    let spentSteps = 0; let childSteps;
    let close; let running;
    try {
      const activated = await this.skillRegistry.resumeActivation(checkpointId, { checkpointStore: this.checkpointStore, approvalAdapter: this.approvalAdapter, workloadToken: options.workloadToken, approval, complete: !continuation });
      this.claimedCheckpointId = checkpointId;
      if (!continuation) return activated;
      // Close the approval before the first tool or nested approval, so a crash or a failed write
      // cannot leave a checkpoint that recovers and runs the same tool again.
      close = approvalCloser(this.checkpointStore, checkpointId, { decisionId: activated.decisionId, evidenceId: activated.evidenceId });
      this.toolGuards ??= new Map(); this.toolGuards.set(runId, close);
      this.suspensionGuards ??= new Map(); this.suspensionGuards.set(runId, close);
      if (continuation.lineage) {
        // Read after the claim: another process may have failed an attempt while Kognita verified this one.
        spentSteps = withSpentSteps(record, await this.checkpointStore.get(checkpointId)).resumePayload.spentSteps ?? 0;
        childSteps = (continuation.maxSteps ?? this.manifest.stepCap) - spentSteps; this.lastRunRemaining = undefined;
      }
      running = true;
      const result = await this.#executeRun({ ...continuation, ...(childSteps === undefined ? {} : { maxSteps: childSteps }), workloadToken: options.workloadToken, skill: { name: activated.skill.name, version: activated.skill.version, sha256: activated.skill.sha256 } }, activated, () => { release(); this.releaseHold?.(); });
      await close();
      return result;
    } catch (error) {
      // No handler runs before close succeeds, so an open claim here is safe to retry.
      if (close && !close.isClosed()) {
        const left = running && childSteps !== undefined ? this.lastRunRemaining ?? childSteps : undefined;
        const current = await this.checkpointStore.get(checkpointId);
        if (current?.status === 'resuming') {
          if (left !== undefined && left < 1) await close();
          else await this.checkpointStore.releaseResuming(checkpointId, left === undefined || left === childSteps ? undefined : { spentSteps: spentSteps + childSteps - left });
        }
      }
      throw error;
    } finally {
      release?.();
      if (close && this.toolGuards.get(runId) === close) this.toolGuards.delete(runId);
      if (close && this.suspensionGuards.get(runId) === close) this.suspensionGuards.delete(runId);
    }
  }
  async resumeFromCheckpoint(checkpointId, approvalTokenOrVerification, options = {}) {
    checkMountedIdentity(this.dispatcher, this.gateway instanceof KognitaGatewayClient ? this.gateway : null);
    if (this.gateway instanceof KognitaGatewayClient && this.gateway.delegated) checkCredentials();
    if (this.dispatcher instanceof KognitaMcpDispatcher) checkIsolation(this.gateway.url, this.dispatcher.endpoint);
    if (!this.checkpointStore) throw new Error('Checkpoint store is required');
    options = { ...options, workloadToken: localToken(this.mode, options.workloadToken) };
    const record = await this.checkpointStore.get(checkpointId);
    if (record?.toolName === 'skill.activate' || record?.resumePayload?.kind === 'skill') return this.resumeSkill(checkpointId, approvalTokenOrVerification, options);
    if (!record || !['pending', 'approved'].includes(record.status)) throw new Error('Checkpoint is not pending');
    if (record.expiresAt && (!Number.isFinite(Date.parse(record.expiresAt)) || Date.parse(record.expiresAt) <= Date.now())) {
      await this.checkpointStore.markClosed(checkpointId, 'expired', {});
      if (record.kind !== 'delegation' && record.toolName !== 'agent.delegate') this.dispatcher.releaseRun?.(record.runId);
      throw new Error('Checkpoint expired');
    }
    if (record.agentId !== this.manifest.agentId || record.resumePayload?.state?.context?.useCase !== this.manifest.useCase || record.resumePayload?.checkpointId !== checkpointId) throw new Error('Checkpoint does not match agent or use case');
    if (record.profileHash !== this.dispatcher.handlers.get(record.toolName)?.profileHash) throw new Error('Checkpoint environment profile mismatch');
    checkResumeOptions(options, record.resumePayload.state.context);
    const runId = record.resumePayload.state.context.runId; const reserved = reservedRuns.get(this);
    // Hold the run ID before the first await, so an overlapping approval cannot start this run from an old state
    // or end the MCP session of the run that continues. An event listener may approve while the suspended run is
    // still returning, so a live run is checked after the approval is verified.
    if (reserved.has(runId)) throw new Error('Run already active');
    const release = this.#hold(runId);
    try { return await this.#resumeApproved(record, approvalTokenOrVerification, options, () => { release(); this.releaseHold?.(); }); } finally { release(); }
  }
  async #resumeApproved(record, approvalTokenOrVerification, options, releaseHold) {
    const checkpointId = record.checkpointId; const runId = record.resumePayload.state.context.runId;
    const context = { ...record.resumePayload.state.context, ...(options.workloadToken ? { workloadToken: options.workloadToken } : {}) };
    // Mounted tools submit the exact checkpoint to MCP for a fresh governed
    // decision. Local checkpoint metadata never authorizes a tool.
    const handler = this.dispatcher.handlers.get(record.toolName)?.handler;
    let verified;
    if (record.resumePayload.pending?.modelHold === true || proxied(this.dispatcher, handler, record.toolName)) {
      const pending = record.resumePayload.pending;
      if (!context.workloadToken || pending.approvalId !== record.approvalId ||
          pending.argumentsHash !== argumentsHash(record.toolArgs) ||
          pending.decisionId !== record.decisionId || pending.evidenceId !== record.evidenceId ||
          pending.agentId !== record.agentId || pending.runId !== record.runId ||
          pending.toolName !== record.toolName) throw new Error('Invalid mounted checkpoint');
      verified = { approvalId: pending.approvalId, decisionId: pending.decisionId, evidenceId: pending.evidenceId };
    } else {
      verified = await this.approvalAdapter.verify({ approvalId: record.approvalId, approval: approvalTokenOrVerification, decisionId: record.decisionId, evidenceId: record.evidenceId, runId: record.runId, agentId: record.agentId, toolName: record.toolName, argumentsHash: argumentsHash(record.toolArgs) }, context);
      if (verified.decisionId !== record.decisionId || verified.evidenceId !== record.evidenceId || String(verified.approvalId) !== String(record.approvalId) || verified.runId !== record.runId || verified.agentId !== record.agentId || verified.toolName !== record.toolName || verified.argumentsHash !== argumentsHash(record.toolArgs)) throw new Error('Kognita did not verify the approval');
      if (['denied', 'expired', 'cancelled'].includes(verified.status)) { await this.checkpointStore.markClosed(checkpointId, verified.status, {}); this.dispatcher.releaseRun?.(record.runId); throw new Error(`Approval ${verified.status}`); }
      if (verified.approved !== true) throw new Error('Kognita did not verify the approval');
    }
    if (activeRuns.get(this).has(runId)) throw new Error('Run already active');
    // If Kognita or its proxy asks for a further approval instead of running the tool, that approval replaces this one.
    let claimed = false; let started = false;
    const close = approvalCloser(this.checkpointStore, checkpointId, { decisionId: verified.decisionId, evidenceId: verified.evidenceId });
    const claim = async () => { if (!claimed) { await this.checkpointStore.claimResuming(checkpointId); claimed = true; this.claimedCheckpointId = checkpointId; } };
    let successorId;
    const handOver = async successor => {
      await claim();
      successorId = successor.checkpointId;
      await close(successor);
    };
    this.suspensionGuards ??= new Map(); this.suspensionGuards.set(runId, handOver);
    try {
      const result = await this.resume(record.resumePayload, { ...verified, decisionId: record.decisionId, evidenceId: record.evidenceId, verification: approvalTokenOrVerification, idempotencyKey: createHash('sha256').update(`${checkpointId}:${record.decisionId}:${record.argumentsHash}`).digest('hex') }, { [durableResume]: true, releaseHold, workloadToken: options.workloadToken, beforeHandler: async () => { await claim(); started = true; }, confirmedHold: () => { started = false; }, afterHandler: async () => { if (started) await close(); }, retryable: async () => !started && ['pending', 'approved', ...(claimed ? ['resuming'] : [])].includes((await this.checkpointStore.get(checkpointId))?.status) });
      if (started) await close();
      return result;
    } catch (error) {
      if (started) {
        try { await close(); } catch { /* keep the claim closed to the retry path only when the write succeeds */ }
      } else if (claimed && !close.isClosed()) {
        // No handler ran and the next approval was not saved, so this approval can be retried.
        if ((await this.checkpointStore.get(checkpointId))?.status === 'resuming') {
          // A store can lose its acknowledgement after persisting a successor.
          // Never reopen the old continuation while that successor exists.
          if (successorId && await this.checkpointStore.get(successorId)) await close();
          else await this.checkpointStore.releaseResuming(checkpointId);
        }
      }
      throw error;
    } finally { if (this.suspensionGuards.get(runId) === handOver) this.suspensionGuards.delete(runId); }
  }
  async resume(checkpoint, approval, options = {}) {
    if ((checkpoint?.checkpointId && !options[durableResume]) || (this.checkpointStore && !options[durableResume])) throw new Error('Use resumeFromCheckpoint for durable checkpoints');
    if (!checkpoint?.state || !checkpoint.pending || !approval || typeof approval.decisionId !== 'string' || approval.decisionId !== checkpoint.pending.decisionId || approval.evidenceId !== checkpoint.pending.evidenceId || !approval.decisionId || !approval.evidenceId) throw new Error('Explicit Kognita approval is required');
    const { state, pending, toolCall, remainingCalls } = structuredClone(checkpoint);
    const resumedArgs = boundArguments(this.dispatcher, pending.toolName, JSON.parse(toolCall.function.arguments), state.context);
    if (state.context.agentId !== this.manifest.agentId || state.context.useCase !== this.manifest.useCase || pending.agentId !== state.context.agentId || pending.runId !== state.context.runId || pending.toolName !== toolCall?.function?.name || pending.argumentsHash !== argumentsHash(resumedArgs) || !Number.isSafeInteger(state.steps) || state.steps < 1 || state.steps > this.manifest.stepCap || !Array.isArray(remainingCalls)) throw new Error('Checkpoint does not match run');
    if (pending.profileHash !== this.dispatcher.handlers.get(pending.toolName)?.profileHash) throw new Error('Checkpoint environment profile mismatch');
    checkResumeOptions(options, state.context);
    // A stored checkpoint from before per-run limits has none of these fields; it ran under the manifest cap.
    if (options[durableResume] && ['maxSteps', 'remainingSteps', 'allowedTools', 'reservations'].every(key => state[key] === undefined)) state.maxSteps = this.manifest.stepCap;
    if (!Number.isSafeInteger(state.maxSteps) || state.maxSteps < 1) throw new Error('Invalid checkpoint step cap');
    const spent = Math.max(state.steps, Number.isSafeInteger(state.remainingSteps) ? Math.max(0, state.maxSteps - state.remainingSteps) : state.steps);
    state.maxSteps = Math.min(state.maxSteps, this.manifest.stepCap);
    state.stepDeficit = (Number.isSafeInteger(state.stepDeficit) ? Math.max(0, state.stepDeficit) : 0) + Math.max(0, spent - state.maxSteps);
    state.remainingSteps = Math.max(0, state.maxSteps - spent);
    if (options.workloadToken) state.context.workloadToken = options.workloadToken;
    if (options[durableResume]) state.releaseHold = options.releaseHold;
    const handle = this.registerRun(state, { unclaimed: Boolean(options.beforeHandler), sandboxProfile: state.sandboxProfile, decisionId: pending.decisionId, evidenceId: pending.evidenceId, delegationDepth: state.context.lineage?.delegationDepth ?? state.delegationDepth, rootRunId: state.context.rootRunId });
    if (state.context.workloadToken) { this.credentials ??= new Map(); this.credentials.set(state.context.runId, state.context.workloadToken); }
    if (state.context.skill) { this.activeSkills ??= new Map(); this.activeSkills.set(state.context.runId, state.context.skill); }
    if (state.context.lineage) { this.lineages ??= new Map(); this.lineages.set(state.context.runId, state.context.lineage); }
    try {
      // A mounted claim can roll back on a confirmed refusal. Do not
      // lend its step budget to children while the proxy is deciding.
      const mounted = proxied(this.dispatcher, this.dispatcher.handlers.get(pending.toolName)?.handler, pending.toolName);
      const activate = () => {
        const applySettled = unclaimedHandles.get(handle);
        unclaimedHandles.delete(handle);
        applySettled?.();
      };
      // Set only once the handler is actually about to run (after approval consumption itself
      // has succeeded), so a later failure (even one that happens after the handler returns) is
      // never mistaken for an approval that never started, and a failed consumption attempt
      // that never reached the handler stays retryable.
      let handlerStarted = false;
      const claim = async () => {
        await options.beforeHandler?.();
        if (!mounted) activate();
      };
      if (pending.modelHold === true) {
        if (!options[durableResume] || !(this.gateway instanceof KognitaGatewayClient) || !this.gateway.delegated ||
            pending.toolName !== modelStep || this.dispatcher.handlers.has(modelStep) || remainingCalls.length ||
            pending.argumentsHash !== argumentsHash(modelBinding(state))) throw new Error('Invalid model checkpoint');
        await claim();
        // Mounted, the claim above leaves the handle unclaimed. Activate only once the
        // retried model call itself returns ALLOW, so a renewed hold stays safe to roll back.
        return await this.loop(state, { ...options, activate: mounted ? activate : undefined });
      }
      // Without a store nothing else records that this approval was used. A new process cannot know, so a run that must
      // survive a restart needs a checkpoint store.
      const once = options[durableResume] ? null : JSON.stringify([pending.decisionId, pending.evidenceId, pending.argumentsHash]);
      if (once && this.#usedApprovals.has(once)) throw new Error('Approval already used');
      if (once) this.#usedApprovals.add(once);
      let result; try { result = await this.tool(state, toolCall, approval, claim, options.afterHandler, options.confirmedHold, () => { handlerStarted = true; }); } catch (error) {
        // Kognita did not confirm the approval, so the tool did not start and a later attempt may use it.
        // Once the handler has started, keep the marker: a later failure, even one that happens
        // after the handler returns, must not permit a second execution.
        if (once && !mounted && !handlerStarted) this.#usedApprovals.delete(once);
        throw error;
      }
      if (mounted && result.status === 'executed') activate();
      // Only a confirmed hold on the original call proves that the preclaimed
      // write did not run. Keep the claim until the atomic handoff succeeds.
      if (mounted && result.status === 'suspended') options.confirmedHold?.();
      if (result.status === 'suspended') { const suspended = await this.suspend(state, toolCall, remainingCalls, result); this.suspendedRuns ??= new Set(); this.suspendedRuns.add(state.context.runId); return suspended; }
      for (let i = 0; i < remainingCalls.length; i++) {
        const next = await this.tool(state, remainingCalls[i]);
        if (next.status === 'suspended') { const suspended = await this.suspend(state, remainingCalls[i], remainingCalls.slice(i + 1), next); this.suspendedRuns ??= new Set(); this.suspendedRuns.add(state.context.runId); return suspended; }
      }
      return await this.loop(state);
    } catch (error) { if (await options.retryable?.().catch(() => false)) (this.suspendedRuns ??= new Set()).add(state.context.runId); this.emit('RUN_ERROR', { runId: state.context.runId, message: error.message, ...errorRefs(error) }); throw error; } finally { this.#finishRun(state, state.context.runId); }
  }
  async suspend(state, toolCall, remainingCalls, result) {
    const guard = this.suspensionGuards?.get(state.context.runId);
    const handle = activeRuns.get(this).get(state.context.runId); if (handle) suspendingHandles.add(handle);
    const { updateReferences: _updateReferences, releaseHold, ...serializableState } = state;
    const savedState = structuredClone(serializableState); delete savedState.context.workloadToken;
    const normalizedArgs = boundArguments(this.dispatcher, toolCall.function.name, JSON.parse(toolCall.function.arguments), state.context);
    const savedCall = { ...toolCall, function: { ...toolCall.function, arguments: JSON.stringify(normalizedArgs) } };
    const checkpoint = { pending: result.checkpoint, state: savedState, toolCall: savedCall, remainingCalls };
    if (this.checkpointStore) {
      if (typeof result.checkpoint.approvalId !== 'string' || !result.checkpoint.approvalId) throw new Error('Missing Kognita approval ID');
      const createdAt = new Date().toISOString();
      const record = { checkpointId: randomUUID(), runId: state.context.runId, sessionId: state.context.sessionId, agentId: state.context.agentId, approvalId: result.checkpoint.approvalId, decisionId: result.decisionId, evidenceId: result.evidenceId, toolName: savedCall.function.name, toolArgs: normalizedArgs, redactedArguments: approvalArguments(savedCall.function.name, normalizedArgs, state.context.workloadToken), profileHash: result.checkpoint.profileHash, argumentsHash: result.checkpoint.argumentsHash, citations: result.citations, evolveLevel: this.manifest.authorityLevel, evolveWording: result.evolveBoundary, status: 'pending', createdAt, expiresAt: result.checkpoint.expiresAt ?? null, updatedAt: createdAt, resumePayload: checkpoint };
      checkpoint.checkpointId = record.checkpointId;
      await this.#saveNext(record, guard); releaseHold?.();
    } else await guard?.();
    const refs = eventRefs(result);
    const eventCheckpoint = this.checkpointStore ? { checkpointId: checkpoint.checkpointId } : {};
    this.emit('APPROVAL_REQUIRED', { runId: state.context.runId, ...eventCheckpoint, approvalId: result.checkpoint.approvalId, argumentsHash: result.checkpoint.argumentsHash, ...refs });
    this.emit('RUN_SUSPENDED', { runId: state.context.runId, ...eventCheckpoint, ...refs });
    return { status: 'suspended', checkpoint, ...refs };
  }
  async tool(state, call, approval, beforeHandler, afterHandler, onNotStarted, onHandlerStart) {
    if (!call?.id || !call.function?.name || typeof call.function.arguments !== 'string') throw new Error('Invalid tool call');
    if (state.allowedTools && !state.allowedTools.includes(call.function.name)) throw new Error('Tool outside run allowlist');
    const entry = this.dispatcher.handlers.get(call.function.name);
    for (const [key, field] of [['requiredPermissions', 'permissions'], ['requiredScopes', 'scopes']]) {
      const required = entry?.[key] ?? entry?.handler?.[key];
      if (required !== undefined && (!Array.isArray(required) || required.some(value => !(state.context[field] ?? []).includes(value)))) throw new Error(`Tool ${field} denied`);
    }
    let args; try { args = JSON.parse(call.function.arguments); } catch { const result = { status: 'executed', failed: true, result: { error: 'Invalid tool arguments' } }; this.emit('TOOL_CALL_END', { runId: state.context.runId, toolCallId: call.id, error: result.result }); state.messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result.result) }); return result; }
    const guard = this.toolGuards?.get(state.context.runId);
    let reserved = false; let refused = false;
    const reserve = guard?.reserveMounted && ['propose', 'apply_proposal'].includes(call.function.name)
      && mountedCall(entry?.handler, call.function.name);
    const before = guard || beforeHandler ? async () => {
      if (reserve) { await guard.reserveMounted(); reserved = true; }
      else if (guard) await guard();
      if (beforeHandler) await beforeHandler();
    } : beforeHandler;
    let result; try { result = await this.dispatcher.dispatch({ toolName: call.function.name, args, context: state.context, approval, beforeHandler: before, onNotStarted, onHandlerStart, onRefusal: () => { refused = true; }, onDecision: refs => {
      this.emit('TOOL_CALL_START', { runId: state.context.runId, toolCallId: call.id, toolName: call.function.name, ...refs });
      this.emit('TOOL_CALL_ARGS', { runId: state.context.runId, toolCallId: call.id, args: approvalArguments(call.function.name, args, state.context.workloadToken), ...refs });
    } }); } catch (error) { if ((beforeHandler && error.validationFailed) || (!error.handlerFailed && !error.validationFailed)) throw error; result = { status: 'executed', failed: true, result: { error: error.message, ...(this.mode === 'local' ? {} : eventRefs(error)) }, ...eventRefs(error) }; }
    finally {
      // Keep the durable reservation for any ambiguous transport failure.
      if (reserved) {
        if (refused || result?.status === 'suspended') await guard.releaseMounted?.();
        else await guard();
      }
    }
    if (result.status === 'executed') {
      if (afterHandler) await afterHandler();
      this.emit('TOOL_CALL_END', { runId: state.context.runId, toolCallId: call.id, ...(result.failed ? { error: result.result } : {}), ...eventRefs(result), ...(Array.isArray(result.result?.sourceCitations) ? { sourceCitations: this.mode === 'local' ? JSON.parse(JSON.stringify(result.result.sourceCitations, withoutReferences)).filter(item => item !== null) : result.result.sourceCitations } : {}) });
      state.messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result.result, this.mode === 'local' ? withoutReferences : undefined) ?? 'null' });
    }
    return result;
  }
  async loop(state, modelRetry) {
    if (modelRetry && !modelRetry[durableResume]) throw new Error("Invalid model retry");
    try {
      if (!Number.isSafeInteger(state.maxSteps) || state.maxSteps < 1) throw new Error('Invalid checkpoint step cap');
      state.maxSteps = Math.min(state.maxSteps, this.manifest.stepCap);
      while (modelRetry || state.steps < Math.min(state.maxSteps, this.manifest.stepCap)) {
        const handle = this.getActiveRunHandle(state.context.runId);
        if (!modelRetry) {
          if (handle) handle.consumeStep();
          state.steps++;
        }
        let response;
        try {
          response = await this.gateway.complete(modelRequest(state), state.context);
        } catch (error) {
          if (!(error instanceof ModelHold) || !this.checkpointStore || this.dispatcher.handlers.has(modelStep)) throw error;
          modelRetry?.confirmedHold?.();
          const args = modelBinding(state);
          const pending = { modelHold: true, toolName: modelStep, argumentsHash: argumentsHash(args),
            runId: state.context.runId, agentId: state.context.agentId, approvalId: error.approvalId,
            decisionId: error.decisionId, evidenceId: error.evidenceId, expiresAt: error.expiresAt };
          const call = { function: { name: modelStep, arguments: JSON.stringify(args) } };
          const suspended = await this.suspend(state, call, [], { ...pending, checkpoint: pending,
            evolveBoundary: 'Act with approval', citations: scrub(error.citations, state.context.workloadToken) });
          (this.suspendedRuns ??= new Set()).add(state.context.runId);
          return suspended;
        }
        await modelRetry?.afterHandler?.();
        await modelRetry?.activate?.();
        modelRetry = undefined;
        const refs = { ...references(response), evolveBoundary: 'Always do' };
        state.updateReferences?.(refs);
        const message = response.choices[0].message;
        state.messages.push(message);
        if (typeof message.content === 'string' && message.content) {
          const messageId = randomUUID();
          this.emit('TEXT_MESSAGE_START', { runId: state.context.runId, messageId, ...refs });
          this.emit('TEXT_MESSAGE_CONTENT', { runId: state.context.runId, messageId, delta: message.content, ...refs });
          this.emit('TEXT_MESSAGE_END', { runId: state.context.runId, messageId, ...refs });
        }
        const calls = message.tool_calls ?? [];
        if (!Array.isArray(calls)) throw new Error('Invalid tool calls');
        if (!calls.length) { this.emit('RUN_FINISHED', { runId: state.context.runId, ...refs }); return { status: 'finished', message, ...refs }; }
        for (let i = 0; i < calls.length; i++) {
          const result = await this.tool(state, calls[i]);
          if (result.status === 'suspended') { const suspended = await this.suspend(state, calls[i], calls.slice(i + 1), result); this.suspendedRuns ??= new Set(); this.suspendedRuns.add(state.context.runId); return suspended; }
        }
      }
      throw new Error('Run step cap exceeded');
    } catch (error) { this.emit('RUN_ERROR', { runId: state.context.runId, message: error.message, ...errorRefs(error) }); throw error; }
  }
  #finishRun(state, runId) {
    const finished = activeRuns.get(this).get(runId);
    this.lastRunSteps = state?.steps ?? this.lastRunSteps ?? 0;
    this.lastRunRemaining = finished?.remainingSteps ?? 0;
    this.credentials?.delete(runId); this.lineages?.delete(runId); this.activeSkills?.delete(runId);
    if (finished) finished.clearCredential?.();
    activeRuns.get(this).delete(runId);
    if (!this.suspendedRuns?.has(runId)) this.dispatcher.releaseRun?.(runId);
    else this.suspendedRuns.delete(runId);
  }
}
function boundArguments(dispatcher, toolName, args, context) { try { return dispatcher.handlers.get(toolName)?.normalize?.(args, context) ?? args; } catch { return args; } }
function eventRefs(value) { return { decisionId: value.decisionId, evidenceId: value.evidenceId, citations: value.citations, evolveBoundary: value.evolveBoundary }; }
// A local run has no evidence, so its events carry the rule that applied and no evidence ID or citation.
function localFields({ evidenceId: _evidenceId, citations, error, ...fields }) { return { ...fields, ...(citations ? { localRule: citations[0] } : {}), ...(error === undefined ? {} : { error: error && typeof error === 'object' ? localFields(error) : error }) }; }
function localLineage({ parentEvidenceId: _parentEvidenceId, ...lineage }) { return lineage; }
// Placeholder references stay inside the runtime, also when a tool returns the result of a child run.
const PLACEHOLDER = /(?:local|not-evidence):[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;
function withoutReferences(key, value) {
  if (key === 'citations' && typeof this.evidenceId === 'string' && this.evidenceId.startsWith('not-evidence:')) return undefined;
  if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).some(name => name.search(PLACEHOLDER) !== -1)) return Object.fromEntries(Object.entries(value).map(([name, item]) => [name.replace(PLACEHOLDER, ''), item]));
  if (typeof value !== 'string') return value;
  const clean = value.replace(PLACEHOLDER, '');
  return clean || !value ? clean : undefined;
}
function errorRefs(error) { return error.decisionId ? eventRefs(error) : {}; }

function checkResumeOptions(options, context) { for (const key of ['purpose', 'subject', 'location', 'principalId']) if (options[key] !== undefined && options[key] !== context[key]) throw new Error(`Resume ${key} mismatch`); }

function approvalArguments(tool, args, workloadToken) {
  const sensitive = /secret|token|password|authorization|cookie|api.?key|private.?key|credential/i;
  const clean = value => visible(redactBearer(value.replace(/-----BEGIN [^-\r\n]+-----[\s\S]*?(?:-----END [^-\r\n]+-----|$)/gi, '[redacted]').replace(/\bAuthorization\s*[:=]\s*Bearer\s+[^\s\"',;]+/gi, 'Authorization: Bearer [redacted]')).replace(/\b(?:password|passwd|secret|token|api[_ -]?key|private[_ -]?key|credential|authorization|key)\b\s*["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '[redacted]').replace(/\b(?:sk|pk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]+\b/g, '[redacted]').split(workloadToken || '\0').join('[redacted]'));
  const safe = (value, key = '') => { if (sensitive.test(key)) return typeof value === 'string' && value.startsWith('secret://') ? value : '[redacted]'; if (Array.isArray(value)) return value.map(v => safe(v)); if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [visible(k),safe(v,k)])); return typeof value === 'string' ? clean(value) : value; };
  if ((tool === 'propose' || tool === 'apply_proposal') && args?.payload !== undefined) {
    const { payload: original, ...rest } = args;
    const payload = JSON.stringify(safe(original));
    return { ...safe(rest),
      kind: safe(args.kind), payloadBytes: Buffer.byteLength(JSON.stringify(args.payload)), payloadPreview: payload.slice(0, 8192), truncated: payload.length > 8192 }; }
  if (tool === 'file_write' && typeof args.content === 'string') { const { content, ...rest } = args; const preview = redactBearer(content.replace(/-----BEGIN [^-\r\n]+-----[\s\S]*?(?:-----END [^-\r\n]+-----|$)/gi, '[redacted]').replace(/\bAuthorization\s*[:=]\s*Bearer\s+[^\s\"',;]+/gi, 'Authorization: Bearer [redacted]')).replace(/\b(?:password|passwd|secret|token|api[_ -]?key|private[_ -]?key|credential|authorization|key)\b\s*["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '[redacted]').replace(/\b(?:sk|pk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]+\b/g, '[redacted]').replace(/\b[A-Za-z0-9+/_=-]{24,}\b/g, '[redacted]'); return { ...safe(rest), contentBytes: Buffer.byteLength(content), contentPreview: clean(preview).slice(0, 8192), truncated: preview.length > 8192, contentHash: createHash('sha256').update(content).digest('hex') }; }
  if (tool === 'shell_execute' || tool === 'shell_exec') { const { secrets, ...rest } = args; return { ...safe(rest), ...(secrets ? { secrets: Object.fromEntries(Object.entries(secrets).map(([k,v]) => [k, typeof v === 'string' && v.startsWith('secret://') ? v : '[redacted]'])) } : {}) }; }
  if (tool === 'browser_fetch') { const { headers, secretHeaders, ...rest } = args; return { ...safe(rest), ...(headers ? { headerNames: Object.keys(headers) } : {}), ...(secretHeaders ? { secretHeaders: Object.fromEntries(Object.entries(secretHeaders).map(([k,v]) => [k, typeof v === 'string' && v.startsWith('secret://') ? v : '[redacted]'])) } : {}) }; }
  return safe(args);
}
