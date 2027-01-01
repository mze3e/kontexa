import { createHash, randomUUID } from 'node:crypto';
import { checkApprovals, checkStores, keepApprovals, decide, freeze, localToken, required, sameMode, scrub, strings, subset, token } from './step5-common.js';
import { FileCheckpointStore, approvalCloser } from './checkpoints.js';
import { rejectCredentials } from './common.js';
import { argumentsHash } from './dispatcher.js';
import { GovernedRuntime } from './runtime.js';
export class RoutineRegistry {
  #items = new Map();
  register(routine) {
    rejectCredentials(routine); for (const key of ['routineId','purpose','subject','agentId','profileHash']) required(routine?.[key], key);
    if (!Number.isSafeInteger(routine.maxSteps) || routine.maxSteps < 1) throw new TypeError('Invalid maxSteps');
    const t = routine.trigger; if (!t || !['schedule','event'].includes(t.type)) throw new TypeError('Invalid trigger');
    if (t.type === 'schedule' && (!Number.isSafeInteger(t.intervalMs) || t.intervalMs < 1)) throw new TypeError('Invalid schedule');
    if (t.type === 'event') { if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(t.eventName ?? '') || !t.schema || typeof t.schema !== 'object' || Array.isArray(t.schema)) throw new TypeError('Invalid event trigger'); for (const type of Object.values(t.schema)) if (!['string','number','boolean'].includes(type)) throw new TypeError('Invalid event schema'); }
    if (routine.skill) { required(routine.skill.name, 'skill name'); required(routine.skill.version, 'skill version'); if (!/^[a-f0-9]{64}$/.test(routine.skill.sha256 ?? '')) throw new TypeError('Invalid skill hash'); }
    if (routine.allowedTools !== undefined) strings(routine.allowedTools, 'allowed tools');
    if (routine.tools !== undefined) {
      if (!Array.isArray(routine.tools)) throw new TypeError('Invalid tools');
      strings(routine.tools.map(tool => tool?.type === 'function' ? tool.function?.name : undefined), 'tools');
      if (routine.allowedTools) subset(routine.tools.map(tool => tool.function.name), routine.allowedTools, 'tools');
    }
    if (this.#items.has(routine.routineId)) throw new Error('Duplicate routine'); const item = freeze(structuredClone(routine)); this.#items.set(item.routineId,item); return item;
  }
  resolve(id) { const item = this.#items.get(id); if (!item) throw new Error('Routine not found'); return item; }
}
function routineDefinition(routine) {
  return { routineId: routine.routineId, purpose: routine.purpose, subject: routine.subject, agentId: routine.agentId, useCase: routine.useCase ?? routine.purpose, model: routine.model ?? '', messages: routine.messages ?? [], scopes: routine.scopes ?? [], entitlements: routine.entitlements ?? [], maxSteps: routine.maxSteps, profileHash: routine.profileHash, skill: routine.skill ?? null, trigger: routine.trigger, ...routineTools(routine) };
}
// What the model may be offered and call. A routine that names neither keeps the definition it was approved with.
function routineTools(routine) { return { ...(routine.tools ? { tools: routine.tools } : {}), ...(routine.allowedTools ? { allowedTools: routine.allowedTools } : {}) }; }
function openResult(base, refs, open, routineHash) {
  const result = { ...base, ...refs, status: 'suspended', checkpointId: open.checkpointId, approvalId: open.approvalId, decisionId: open.decisionId, evidenceId: open.evidenceId, citations: open.citations ?? [] };
  return open.toolName === 'routine.trigger' && open.toolArgs?.routineHash !== routineHash ? { ...result, status: 'blocked', reason: 'Open approval belongs to an earlier routine definition' } : result;
}
const REPLACED = 'routine.replaced';
export class RoutineRunner {
  #firings = new Map();
  #lastSlot = new Map();
  #lastScheduled = new Map();
  #claimNonces = new Map();
  #retrySlots = new Set();
  #retryScheduled = new Map();
  #retrySlotStarts = new Map();
  #retryByRoutine = new Map();
  #active = new Set();
  constructor({ registry, skills, dispatcher, runtime, dedupFilePath, checkpointStore, approvalAdapter, now = () => Date.now() }) {
    if (!(registry instanceof RoutineRegistry) || !dispatcher || !(runtime instanceof GovernedRuntime) || typeof now !== 'function') throw new TypeError('Invalid routine runner');
    sameMode(runtime, dispatcher);
    if (runtime.mode === 'local') approvalAdapter ??= runtime.approvalAdapter;
    Object.assign(this, { registry, skills, dispatcher, runtime, checkpointStore, approvalAdapter: checkApprovals(runtime.mode, runtime.dispatcher.approvals, approvalAdapter), now });
    checkStores(runtime.mode, checkpointStore, this.approvalAdapter); keepApprovals(this, runtime.mode);
    if (dedupFilePath !== undefined) this.dedupStore = new FileCheckpointStore(dedupFilePath);
  }
  #validateRoutine(routine) {
    if (typeof routine.model !== 'string' || !routine.model) throw new TypeError('Messages and model are required');
    if (routine.messages !== undefined && !Array.isArray(routine.messages)) throw new TypeError('Messages and model are required');
    if (routine.skill) {
      if (!this.skills || this.runtime.skillRegistry !== this.skills) throw new Error('Skill registry required');
      const skill = this.skills.resolve(routine.skill.name, routine.skill.version, routine.skill.sha256);
      if (skill.declaredPermissions.purpose !== routine.purpose) throw new Error('Skill purpose mismatch');
      if (this.runtime.dispatcher.handlers.size) subset(skill.declaredTools, [...this.runtime.dispatcher.handlers.keys()], 'tools');
      subset(skill.declaredPermissions.scopes, routine.scopes ?? [], 'scopes');
      subset(skill.declaredPermissions.entitlements, routine.entitlements ?? [], 'entitlements');
    }
  }
  async fire({ routineId, triggerId, scheduledAt, eventName, payload, workloadToken, tokenExpiresAt }) {
    workloadToken = localToken(this.runtime.mode, workloadToken);
    const routine = this.registry.resolve(routineId); const t = routine.trigger;
    if (this.runtime.manifest.agentId !== routine.agentId || this.runtime.manifest.useCase !== (routine.useCase ?? routine.purpose)) throw new Error('Routine runtime identity mismatch');
    this.#validateRoutine(routine);
    let slot; let event; let canonicalScheduledAt; let slotStart;
    if (t.type === 'schedule') {
      const time = Date.parse(scheduledAt); const now = Number(this.now());
      const driftMs = Math.min(5000, Math.max(1, Math.floor(t.intervalMs / 10)));
      if (!Number.isFinite(time) || !Number.isFinite(now) || time > now) throw new TypeError('Invalid or premature scheduled time');
      slotStart = Math.floor(time / t.intervalMs) * t.intervalMs;
      const nextSlot = slotStart + t.intervalMs;
      const previous = this.dedupStore ? await this.dedupStore.locked(store => store.items[`last:${routineId}`] ?? null) : null;
      const previousSlot = this.#lastSlot.get(routineId) ?? previous?.slot;
      const previousScheduled = this.#lastScheduled.get(routineId) ?? previous?.scheduledAt;
      if ((!Number.isFinite(previousSlot) || slotStart <= previousSlot) && nextSlot - time <= driftMs && now >= nextSlot - driftMs) slotStart = nextSlot;
      const edgeWindow = t.intervalMs >= 86400000 ? driftMs + 250 : 2 * driftMs;
      const elapsedToleranceMs = Math.min(6000, Math.max(1, Math.floor(t.intervalMs / 10)));
      if (Number.isFinite(previousSlot) && slotStart <= previousSlot && Number.isFinite(previousScheduled) && time - previousScheduled >= t.intervalMs - elapsedToleranceMs && (previousSlot + t.intervalMs) - time <= edgeWindow) slotStart = previousSlot + t.intervalMs;
      let retrySlot = this.#retrySlotStarts.get(`${routineId}:${new Date(time).toISOString()}`) ?? (this.dedupStore ? await this.dedupStore.locked(store => Object.values(store.items).find(item => item?.state === 'retryable' && item.routineId === routineId && item.scheduledAt === new Date(time).toISOString())?.slotStart) : undefined);
      if (!Number.isFinite(retrySlot)) {
        const candidates = this.dedupStore ? await this.dedupStore.locked(store => Object.values(store.items).filter(item => item?.state === 'retryable' && item.routineId === routineId)) : [];
        if (this.#retryByRoutine.has(routineId)) candidates.push(this.#retryByRoutine.get(routineId));
        const pending = candidates.map(item => ({ slotStart: item.slotStart, scheduled: Date.parse(item.scheduledAt) })).filter(item => Number.isFinite(item.slotStart) && time >= item.scheduled && time - item.scheduled < t.intervalMs - elapsedToleranceMs).sort((a, b) => b.scheduled - a.scheduled)[0];
        if (pending) retrySlot = pending.slotStart;
      }
      if (Number.isFinite(retrySlot)) slotStart = retrySlot;
      const current = Math.floor(now / t.intervalMs) * t.intervalMs;
      const earlyWindow = (Number.isFinite(retrySlot) || slotStart === previousSlot + t.intervalMs) ? edgeWindow : driftMs;
      if (slotStart > now + earlyWindow) throw new TypeError('Schedule slot is not due');
      if (slotStart !== current && !(slotStart === current + t.intervalMs && now >= slotStart - earlyWindow)) throw new TypeError('Schedule slot is not current');
      slot = new Date(slotStart).toISOString();
      canonicalScheduledAt = new Date(time).toISOString();
    } else {
      if (eventName !== t.eventName || !payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(k => !Object.hasOwn(t.schema,k)) || Object.entries(t.schema).some(([k,v]) => typeof payload[k] !== v)) throw new TypeError('Invalid event payload');
      rejectCredentials(payload); event = freeze(structuredClone(payload));
    }
    const id = t.type === 'schedule' ? slot : required(triggerId, 'trigger ID');
    const key = createHash('sha256').update(JSON.stringify([routineId,id])).digest('hex');
    if (t.type === 'schedule' && this.#active.has(routineId)) throw new Error('Routine already running');
    if (t.type === 'schedule') {
      const existingClaim = this.dedupStore ? await this.dedupStore.locked(store => store.items[key] ?? null) : null;
      const retryingSameSlot = existingClaim?.state === 'retryable' || this.#retrySlots.has(key);
      const originalScheduled = existingClaim?.scheduledAt ?? this.#retryScheduled.get(key);
      if ((retryingSameSlot || existingClaim?.state === 'claimed') && typeof originalScheduled === 'string') canonicalScheduledAt = originalScheduled;
      const lastScheduled = this.#lastScheduled.get(routineId) ?? (this.dedupStore ? (await this.dedupStore.locked(store => store.items[`last:${routineId}`]?.scheduledAt ?? null)) : null);
      const elapsedToleranceMs = Math.min(6000, Math.max(1, Math.floor(t.intervalMs / 10)));
      const existing = this.#firings.has(key) || (existingClaim && existingClaim.state !== 'retryable');
      if (!existing && !retryingSameSlot && Number.isFinite(lastScheduled) && Date.parse(canonicalScheduledAt) - lastScheduled < t.intervalMs - elapsedToleranceMs) throw new TypeError('Schedule interval has not elapsed');
    }
    const base = { routineId, triggerType: t.type, triggerId: id, idempotencyKey: key };
    const runId = randomUUID(); const context = { runId, agentId: routine.agentId, useCase: routine.useCase ?? routine.purpose, actorType: 'system', systemActor: true, purpose: routine.purpose, subject: routine.subject, scopes: routine.scopes ?? [], entitlements: routine.entitlements ?? [], workloadToken, tokenExpiresAt };
    const definition = routineDefinition(routine);
    const args = { ...base, profileHash: routine.profileHash, maxSteps: routine.maxSteps, model: routine.model ?? '', messages: routine.messages ?? [], routineHash: argumentsHash(definition), ...routineTools(routine), ...(routine.skill ? { skill: routine.skill } : {}), ...(slot ? { slot, scheduledAt: canonicalScheduledAt } : { eventName, payload: event, payloadHash: argumentsHash(event) }) };
    let refs;
    try { refs = await decide(this.dispatcher, 'routine.trigger', args, context); }
    catch { return { ...base, status: 'blocked', decisionId: null, evidenceId: null, citations: [], reason: 'Trigger validation or governance failed' }; }
    if (refs.outcome !== 'ALLOW' && refs.outcome !== 'HUMAN_APPROVAL') return { ...base, ...refs, status: 'blocked' };
    // Only a caller authenticated and authorized by Kognita can inspect an open approval.
    const open = await this.#openTrigger(key);
    if (open) return openResult(base, refs, open, args.routineHash);
    if (this.#firings.has(key)) {
      const prior = await this.#firings.get(key);
      const next = prior?.status === 'suspended' && this.checkpointStore ? await this.#liveApproval(prior.checkpointId, await this.#listOpen()) : null;
      if (next) return openResult(base, refs, next, args.routineHash);
      if (prior?.status === 'fired' || prior?.status === 'suspended') return { ...base, ...refs, status: 'blocked', reason: 'Duplicate trigger' };
      return prior;
    }
    const promise = this.#claimAndFire({ routine, base, context, args, event, refs, slotStart, scheduledAt: canonicalScheduledAt }); this.#firings.set(key, promise);
    let result; try { result = await promise; } catch (error) { this.#firings.delete(key); await this.#setClaim(key, { state: 'retryable' }); throw error; }
    if (result.status === 'blocked' || (result.status === 'failed' && result.retryable !== false)) this.#firings.delete(key);
    return result;
  }
  async #setClaim(key, value) {
    if (!this.dedupStore) return true;
    const nonce = this.#claimNonces.get(key);
    return this.dedupStore.locked(store => { const current = store.items[key]; if (!nonce || current?.nonce !== nonce) return false; store.items[key] = { ...current, ...value }; return true; }, true);
  }
  #releaseExpired(record) {
    if (record.kind === 'delegation' || record.toolName === 'agent.delegate') return;
    this.runtime.dispatcher.releaseRun?.(record.runId);
  }
  async #openTrigger(key) {
    if (!this.checkpointStore) return null;
    const listed = await this.#listOpen();
    const pending = listed.find(item => item.toolName === 'routine.trigger' && item.toolArgs?.idempotencyKey === key);
    if (pending) return pending;
    const claim = this.dedupStore ? await this.dedupStore.locked(store => store.items[key] ?? null) : null;
    return await this.#liveApproval(claim?.nextCheckpointId, listed) ?? this.#liveApproval(claim?.checkpointId, listed);
  }
  #listOpen() { return this.checkpointStore.listPending({}, record => this.#releaseExpired(record)); }
  // A store can save a run's next approval and still report an error. That approval continues the run, so the
  // trigger must not start it again, also when someone has already used that approval. If the store cannot be read,
  // the trigger stays closed.
  async #savedApproval(asked) {
    if (!asked) return null;
    try { const saved = await this.runtime.checkpointStore.get(asked); return saved?.toolName === REPLACED ? null : saved; } catch { return {}; }
  }
  // Before a trigger is taken over, a closed record takes the ID of an approval that was recorded but never saved. A store
  // refuses a second save of an ID, so a process that was only paused cannot save that approval later. Returns false if
  // it was saved after all, or if the store cannot be used.
  async #replaceUnsaved(asked, refs) {
    if (!asked) return true;
    try {
      const { checkpointStore } = this.runtime; const existing = await checkpointStore.get(asked); if (existing) return existing.toolName === REPLACED;
      const now = new Date().toISOString(); const { agentId, authorityLevel } = this.runtime.manifest;
      // A store may insist on every required field. The references are those of the decision that starts the trigger again.
      await checkpointStore.save({ checkpointId: asked, runId: asked, sessionId: asked, agentId, approvalId: asked, decisionId: refs.decisionId, evidenceId: refs.evidenceId, citations: refs.citations, toolName: REPLACED, evolveLevel: authorityLevel, evolveWording: refs.evolveBoundary, status: 'cancelled', createdAt: now, updatedAt: now, expiresAt: null, resolution: {} }); return true;
    } catch { return false; }
  }
  // The inbox resumes a run's later approvals through the runtime, so follow the run to the one that is open now.
  async #liveApproval(checkpointId, listed) {
    const record = checkpointId ? await this.checkpointStore.get(checkpointId) : null;
    if (!record || ['pending', 'approved', 'resuming'].includes(record.status)) return record;
    return listed.find(item => item.runId === record.runId) ?? null;
  }
  async #markToolRan(key, nonce, value = true) {
    if (!this.dedupStore) return;
    await this.dedupStore.locked(store => { const current = store.items[key]; if (current && ['claimed', 'suspended'].includes(current.state) && current.nonce === nonce) store.items[key] = { ...current, toolRan: value }; }, true);
    const saved = await this.dedupStore.locked(store => store.items[key] ?? null);
    if (saved?.toolRan !== value || saved.nonce !== nonce) throw new Error('Routine tool marker was not saved');
  }
  async #claimAndFire(input) {
    const { routine, base, context, args, event, refs, slotStart, scheduledAt } = input; const key = base.idempotencyKey;
    const scheduledMs = scheduledAt ? Date.parse(scheduledAt) : undefined;
    if (this.dedupStore) {
      const nonce = randomUUID();
      const stale = item => item?.state === 'claimed' && Date.now() - Date.parse(item.claimedAt ?? 0) > 30000;
      const held = await this.dedupStore.locked(store => store.items[key] ?? null); const next = held?.nextCheckpointId ?? null;
      // A live claim may be about to save its approval, so only a trigger that can be taken over gets this far.
      if (held && (held.toolRan || (held.state !== 'retryable' && !stale(held))) || !await this.#replaceUnsaved(next, refs)) return { ...base, status: 'blocked', decisionId: null, evidenceId: null, citations: [], reason: 'Duplicate trigger' };
      const claimed = await this.dedupStore.locked(store => { const existing = store.items[key]; if (existing?.toolRan || (existing?.nextCheckpointId ?? null) !== next) return false; if (stale(existing)) existing.state = 'retryable'; if (existing && existing.state !== 'retryable') return false; store.items[key] = { state: 'claimed', claimedAt: new Date().toISOString(), nonce, toolRan: false, ...(refs.outcome === 'HUMAN_APPROVAL' ? { awaitsApproval: true } : {}), ...(scheduledAt ? { scheduledAt, slotStart, routineId: routine.routineId } : {}) }; if (slotStart !== undefined) store.items[`last:${routine.routineId}`] = { slot: slotStart, scheduledAt: scheduledMs, at: scheduledMs }; return nonce; }, true);
      if (claimed) this.#claimNonces.set(key, claimed);
      if (!claimed) return { ...base, status: 'blocked', decisionId: null, evidenceId: null, citations: [], reason: 'Duplicate trigger' };
    }
    if (slotStart !== undefined) { this.#lastSlot.set(routine.routineId, slotStart); if (Number.isFinite(scheduledMs)) this.#lastScheduled.set(routine.routineId, scheduledMs); }
    if (refs.outcome === 'HUMAN_APPROVAL') {
      if (!this.checkpointStore || !refs.approvalId) { await this.#setClaim(key, { state: 'retryable' }); return { ...base, ...refs, status: 'blocked', reason: 'Checkpoint store and approval ID required' }; }
      const raced = await this.#openTrigger(key);
      if (raced) return openResult(base, refs, raced, args.routineHash);
      const checkpointId = randomUUID(); const createdAt = new Date().toISOString(); const { workloadToken, tokenExpiresAt, ...safeContext } = context;
      // Recorded before the approval is saved, so that a later firing finds it also while it is being resumed.
      if (!await this.#setClaim(key, { checkpointId })) throw new Error('Routine claim was lost');
      await this.checkpointStore.save({ checkpointId, runId: context.runId, sessionId: context.runId, agentId: context.agentId, ...refs, toolName: 'routine.trigger', toolArgs: args, argumentsHash: argumentsHash(args), evolveLevel: this.runtime.manifest.authorityLevel, evolveWording: refs.evolveBoundary, status: 'pending', createdAt, updatedAt: createdAt, expiresAt: refs.expiresAt ?? null, resumePayload: { kind: 'routine', context: safeContext, event } });
      await this.#setClaim(key, { state: 'suspended', checkpointId });
      return { ...base, ...refs, status: 'suspended', checkpointId };
    }
    return this.#execute(input);
  }
  async #execute({ routine, base, context, event, refs, scheduledAt, approval }) {
    this.#active.add(routine.routineId);
    this.#retryByRoutine.delete(routine.routineId);
    let toolRan = false; let progressed = false; let asked;
    const nonce = this.#claimNonces.get(base.idempotencyKey);
    const heartbeat = this.dedupStore ? setInterval(() => { this.dedupStore.locked(store => { const current = store.items[base.idempotencyKey]; if (current?.state === 'claimed' && current.nonce === nonce) store.items[base.idempotencyKey] = { ...current, claimedAt: new Date().toISOString() }; }, true).catch(() => {}); }, 10000) : null;
    this.runtime.toolGuards ??= new Map();
    const toolGuard = async () => { await approval?.(); await this.#markToolRan(base.idempotencyKey, nonce); toolRan = true; };
    let firstWrite = false;
    toolGuard.reserveMounted = async () => {
      firstWrite = !toolRan;
      if (firstWrite && approval) {
        if (!approval.reserveMounted) { await toolGuard(); firstWrite = false; return; }
        await approval.reserveMounted(true);
      }
      await this.#markToolRan(base.idempotencyKey, nonce);
      toolRan = true;
    };
    toolGuard.releaseMounted = async () => {
      if (!firstWrite) return;
      await this.#markToolRan(base.idempotencyKey, nonce, false);
      if (approval) await approval.reserveMounted(false);
      toolRan = false;
    };
    this.runtime.toolGuards.set(context.runId, toolGuard);
    const shared = this.runtime.checkpointStore === this.checkpointStore;
    this.runtime.suspensionGuards ??= new Map();
    const suspensionGuard = async successor => {
      if (approval && !shared) await approval();
      // Record the next approval before it is saved. If this process stops before it records the suspension, the trigger
      // can still tell that its run goes on, and does not start it again.
      if (successor && !await this.#setClaim(base.idempotencyKey, { nextCheckpointId: successor.checkpointId })) throw new Error('Routine claim was lost');
      asked = successor?.checkpointId;
      if (approval && shared) await approval(successor); else if (successor) await this.runtime.checkpointStore.save(successor);
      // A process that was paused between those two writes can have lost its claim to another one, which then asks for an
      // approval of its own. Renewing the claim shows that, and stops another process from taking it over from here on.
      if (successor && !approval && !await this.#setClaim(base.idempotencyKey, { claimedAt: new Date().toISOString() }).catch(() => true)) {
        await this.runtime.checkpointStore.markClosed(successor.checkpointId, 'cancelled', {}); asked = undefined;
        throw new Error('Routine claim was lost');
      }
    };
    this.runtime.suspensionGuards.set(context.runId, suspensionGuard);
    try {
      this.#validateRoutine(routine);
      const result = await this.runtime.run({ messages: [...structuredClone(routine.messages ?? []), ...(event ? [{ role: 'user', content: `Routine event: ${JSON.stringify(event)}` }] : [])], model: routine.model, runId: context.runId, workloadToken: context.workloadToken, purpose: routine.purpose, subject: routine.subject, profileHash: routine.profileHash, maxSteps: routine.maxSteps, scopes: routine.scopes ?? [], entitlements: routine.entitlements ?? [], skill: routine.skill, ...structuredClone(routineTools(routine)), ...(event ? { event } : {}) });
      progressed = true;
      if (result?.status === 'suspended') {
        const checkpointId = result.checkpointId ?? result.checkpoint?.checkpointId;
        const output = scrub({ ...base, ...refs, status: 'suspended', runId: context.runId, ...(checkpointId ? { checkpointId } : {}), ...(result.approvalId ?? result.checkpoint?.pending?.approvalId ? { approvalId: result.approvalId ?? result.checkpoint.pending.approvalId } : {}), result }, context.workloadToken);
        await this.#setClaim(base.idempotencyKey, { state: 'suspended', ...(checkpointId ? { checkpointId } : {}) }); return output;
      }
      const output = scrub({ ...base, ...refs, status: 'fired', runId: context.runId, result }, context.workloadToken);
      await this.#setClaim(base.idempotencyKey, { state: 'completed' }); return output;
    } catch {
      const saved = toolRan || progressed ? null : await this.#savedApproval(asked);
      const retryable = !toolRan && !progressed && !saved;
      if (retryable) { this.#retrySlots.add(base.idempotencyKey); if (scheduledAt) { this.#retryScheduled.set(base.idempotencyKey, scheduledAt); this.#retrySlotStarts.set(`${routine.routineId}:${scheduledAt}`, Date.parse(base.triggerId)); this.#retryByRoutine.set(routine.routineId, { scheduledAt, slotStart: Date.parse(base.triggerId) }); } } else { this.#retrySlots.delete(base.idempotencyKey); this.#retryScheduled.delete(base.idempotencyKey); if (scheduledAt) this.#retrySlotStarts.delete(`${routine.routineId}:${scheduledAt}`); }
      let owned;
      try { owned = await this.#setClaim(base.idempotencyKey, saved?.checkpointId ? { state: 'suspended', checkpointId: saved.checkpointId } : { state: retryable ? 'retryable' : 'completed', toolRan }); }
      catch (error) { if (!progressed && !toolRan) throw error; owned = false; }
      let effectiveRetryable = retryable && owned;
      if (retryable && !owned && this.dedupStore) {
        const current = await this.dedupStore.locked(store => store.items[base.idempotencyKey] ?? null);
        effectiveRetryable = current ? current.toolRan !== true : true;
      }
      return { ...base, ...refs, status: 'failed', reason: 'Routine execution failed', retryable: effectiveRetryable, ...(saved?.checkpointId ? { checkpointId: saved.checkpointId, approvalId: saved.approvalId } : {}) };
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      // The run's next approval may already be resuming under guards of its own, which close it when it is replaced.
      if (this.runtime.toolGuards.get(context.runId) === toolGuard) this.runtime.toolGuards.delete(context.runId);
      if (this.runtime.suspensionGuards.get(context.runId) === suspensionGuard) this.runtime.suspensionGuards.delete(context.runId);
      this.#active.delete(routine.routineId);
    }
  }
  async resumeTrigger(checkpointId, { workloadToken, approval }) {
    if (!this.checkpointStore || !this.approvalAdapter) throw new Error('Approval configuration required');
    workloadToken = localToken(this.runtime.mode, workloadToken);
    const record = await this.checkpointStore.get(checkpointId);
    if (!record || !['pending', 'approved'].includes(record.status) || record.toolName !== 'routine.trigger' || record.resumePayload?.kind !== 'routine') throw new Error('Invalid routine checkpoint');
    const routine = this.registry.resolve(record.toolArgs.routineId);
    if (record.toolArgs.routineHash !== argumentsHash(routineDefinition(routine))) throw new Error('Routine definition changed');
    if (this.runtime.manifest.agentId !== routine.agentId || record.agentId !== routine.agentId || this.runtime.manifest.useCase !== (routine.useCase ?? routine.purpose)) throw new Error('Routine runtime identity mismatch');
    const context = { ...record.resumePayload.context, workloadToken };
    token(context);
    const request = { approvalId: record.approvalId, approval, decisionId: record.decisionId, evidenceId: record.evidenceId, runId: record.runId, agentId: record.agentId, toolName: record.toolName, argumentsHash: argumentsHash(record.toolArgs) };
    const verified = await this.approvalAdapter.verify(request, context);
    for (const key of ['approvalId','decisionId','evidenceId','runId','agentId','toolName','argumentsHash']) if (String(verified?.[key]) !== String(request[key])) throw new Error('Kognita approval mismatch');
    if (['denied', 'expired', 'cancelled'].includes(verified.status)) { await this.checkpointStore.markClosed(checkpointId, verified.status, {}); throw new Error(`Approval ${verified.status}`); }
    if (verified.approved !== true || typeof verified.approver !== 'string' || !verified.approver.trim()) throw new Error('Kognita did not verify the approval');
    await this.checkpointStore.claimResuming(checkpointId);
    const { routineId, triggerType, triggerId, idempotencyKey } = record.toolArgs;
    // As for skills and delegations, the approval closes before the first tool or nested approval.
    const close = approvalCloser(this.checkpointStore, checkpointId, { decisionId: record.decisionId, evidenceId: record.evidenceId });
    if (this.checkpointStore.reserveMounted)
      close.reserveMounted = reserved => this.checkpointStore.reserveMounted(checkpointId, reserved);
    let executionSettled = false;
    try {
    const prior = await this.#firings.get(idempotencyKey);
    if (prior && (prior.status === 'fired' || (prior.status === 'failed' && prior.retryable === false) || (prior.status === 'suspended' && prior.checkpointId !== checkpointId))) { executionSettled = true; throw new Error('Routine already ran or execution completed'); }
    if (this.dedupStore) {
      const nonce = randomUUID();
      // A claim that waits for a trigger approval but names none yet has not started the run, so this approval may take it.
      const matches = item => item.checkpointId === checkpointId || (item.checkpointId === undefined && item.awaitsApproval === true);
      const claimed = await this.dedupStore.locked(store => { const existing = store.items[idempotencyKey]; if (existing?.toolRan || existing?.state === 'completed' || (existing && !matches(existing))) return false; store.items[idempotencyKey] = { ...(existing ?? {}), checkpointId, state: 'claimed', claimedAt: new Date().toISOString(), nonce, toolRan: false }; return nonce; }, true);
      if (!claimed) { executionSettled = true; throw new Error('Routine tool already ran or execution completed'); }
      this.#claimNonces.set(idempotencyKey, claimed);
    }
      const result = await this.#execute({ routine, base: { routineId, triggerType, triggerId, idempotencyKey }, context, event: record.resumePayload.event && freeze(structuredClone(record.resumePayload.event)), refs: { decisionId: record.decisionId, evidenceId: record.evidenceId, citations: record.citations, evolveBoundary: record.evolveBoundary }, scheduledAt: record.toolArgs.scheduledAt, approval: close });
      // #execute reports retryable only when no handler was allowed to start; a tool event alone does not mean one ran.
      if (result.status === 'failed' && result.retryable) {
        this.#firings.delete(idempotencyKey);
        // A spent approval cannot be retried, but the trigger can fire again and ask for a new one.
        if (close.isClosed() || (await this.checkpointStore.get(checkpointId))?.status !== 'resuming') return { ...result, retryable: false };
        await this.checkpointStore.releaseResuming(checkpointId); return result;
      }
      executionSettled = true;
      this.#firings.set(idempotencyKey, Promise.resolve(result));
      // With a saved successor and a failed report, this approval may already be closed.
      if (close.isClosed() || (await this.checkpointStore.get(checkpointId))?.status === 'resuming') await close();
      return result;
    } catch (error) {
      if (!executionSettled && !close.isClosed()) await this.checkpointStore.releaseResuming(checkpointId);
      else { try { await close(); } catch { /* the run already happened */ } }
      throw error;
    }
  }
}
