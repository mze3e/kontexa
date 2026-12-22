import { createHash, randomUUID } from 'node:crypto';
import { decide, freeze, required, scrub } from './step5-common.js';
import { FileCheckpointStore } from './checkpoints.js';
import { rejectCredentials } from './common.js';
export class RoutineRegistry {
  #items = new Map();
  register(routine) {
    rejectCredentials(routine); for (const key of ['routineId','purpose','subject','agentId','profileHash']) required(routine?.[key], key);
    if (!Number.isSafeInteger(routine.maxSteps) || routine.maxSteps < 1) throw new TypeError('Invalid maxSteps');
    const t = routine.trigger; if (!t || !['schedule','event'].includes(t.type)) throw new TypeError('Invalid trigger');
    if (t.type === 'schedule' && (!Number.isSafeInteger(t.intervalMs) || t.intervalMs < 1)) throw new TypeError('Invalid schedule');
    if (t.type === 'event') { if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(t.eventName ?? '') || !t.schema || typeof t.schema !== 'object' || Array.isArray(t.schema)) throw new TypeError('Invalid event trigger'); for (const type of Object.values(t.schema)) if (!['string','number','boolean'].includes(type)) throw new TypeError('Invalid event schema'); }
    if (routine.skill) { required(routine.skill.name, 'skill name'); required(routine.skill.version, 'skill version'); if (!/^[a-f0-9]{64}$/.test(routine.skill.sha256 ?? '')) throw new TypeError('Invalid skill hash'); }
    if (this.#items.has(routine.routineId)) throw new Error('Duplicate routine'); const item = freeze(structuredClone(routine)); this.#items.set(item.routineId,item); return item;
  }
  resolve(id) { const item = this.#items.get(id); if (!item) throw new Error('Routine not found'); return item; }
}
export class RoutineRunner {
  #firings = new Map();
  constructor({ registry, skills, dispatcher, run, dedupFilePath }) { if (!(registry instanceof RoutineRegistry) || !dispatcher || typeof run !== 'function') throw new TypeError('Invalid routine runner'); Object.assign(this, { registry, skills, dispatcher, run }); if (dedupFilePath !== undefined) this.dedupStore = new FileCheckpointStore(dedupFilePath); }
  async fire({ routineId, triggerId, scheduledAt, eventName, payload, workloadToken, tokenExpiresAt }) {
    const routine = this.registry.resolve(routineId); const t = routine.trigger; const id = required(triggerId ?? scheduledAt, 'trigger ID');
    if (t.type === 'schedule' && (!scheduledAt || !Number.isFinite(Date.parse(scheduledAt)))) throw new TypeError('Invalid scheduled time');
    if (t.type === 'event') { if (eventName !== t.eventName || !payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(k => !Object.hasOwn(t.schema,k)) || Object.entries(t.schema).some(([k,v]) => typeof payload[k] !== v)) throw new TypeError('Invalid event payload'); rejectCredentials(payload); }
    const key = createHash('sha256').update(JSON.stringify([routineId,id])).digest('hex');
    if (this.#firings.has(key)) return this.#firings.get(key);
    const promise = this.#claimAndFire(routine, id, key, { workloadToken, tokenExpiresAt }); this.#firings.set(key,promise); return promise;
  }
  async #claimAndFire(routine, id, key, credential) {
    if (this.dedupStore) {
      const claimed = await this.dedupStore.locked(store => { if (store.items[key]) return false; store.items[key] = { claimed: true }; return true; }, true);
      if (!claimed) return { routineId: routine.routineId, triggerType: routine.trigger.type, triggerId: id, idempotencyKey: key, status: 'blocked', decisionId: null, evidenceId: null, citations: [], reason: 'Duplicate trigger' };
    }
    return this.#fire(routine, id, key, credential);
  }
  async #fire(routine, triggerId, idempotencyKey, credential) {
    const base = { routineId: routine.routineId, triggerType: routine.trigger.type, triggerId, idempotencyKey }; const runId = randomUUID();
    try {
      if (routine.skill) { if (!this.skills) throw new Error('Skill registry required'); this.skills.resolve(routine.skill.name,routine.skill.version,routine.skill.sha256); }
      const context = { runId, agentId: routine.agentId, purpose: routine.purpose, subject: routine.subject, ...credential };
      const refs = await decide(this.dispatcher, 'routine.trigger', { ...base, profileHash: routine.profileHash, maxSteps: routine.maxSteps, ...(routine.skill ? { skill: routine.skill } : {}) }, context);
      if (refs.outcome !== 'ALLOW') return { ...base, ...refs, status: refs.outcome === 'HUMAN_APPROVAL' ? 'suspended' : 'blocked' };
      const outcome = await this.run({ ...routine, runId, workloadToken: credential.workloadToken, governance: refs, idempotencyKey });
      return scrub({ ...base, ...refs, status: 'fired', runId, result: outcome }, credential.workloadToken);
    } catch { return { ...base, status: 'blocked', decisionId: null, evidenceId: null, citations: [], reason: 'Trigger validation or governance failed' }; }
  }
}
