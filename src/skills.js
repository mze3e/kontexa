import { randomUUID } from 'node:crypto';
import { argumentsHash } from './dispatcher.js';
import { decide, freeze, required, strings, subset, token } from './step5-common.js';
import { rejectCredentials } from './common.js';
import { outcomeToBoundary } from './evolve.js';

export function computeSkillHash(manifest) { const { sha256, ...content } = manifest; return argumentsHash(content); }
function validate(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new TypeError('Invalid skill');
  if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(manifest.name ?? '')) throw new TypeError('Invalid skill name');
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(manifest.version ?? '')) throw new TypeError('Skill version must be pinned semver');
  if (typeof manifest.instructions !== 'string' || !manifest.instructions.trim()) throw new TypeError('Invalid instructions'); strings(manifest.declaredTools, 'declared tools');
  const p = manifest.declaredPermissions; if (!p || typeof p !== 'object') throw new TypeError('Declared permissions required');
  required(p.purpose, 'purpose'); strings(p.scopes, 'scopes'); strings(p.entitlements, 'entitlements');
  if (!/^[a-f0-9]{64}$/.test(manifest.sha256 ?? '') || computeSkillHash(manifest) !== manifest.sha256) throw new Error('Skill hash mismatch');
  rejectCredentials(manifest);
}
export class SkillRegistry {
  #skills = new Map();
  register(manifest) { validate(manifest); const key = `${manifest.name}@${manifest.version}`; if (this.#skills.has(key)) throw new Error('Duplicate skill'); const item = freeze(structuredClone(manifest)); this.#skills.set(key, item); return item; }
  resolve(name, version, expectedHash) { const item = this.#skills.get(`${name}@${version}`); if (!item) throw new Error('Skill not found'); validate(item); if (typeof expectedHash !== 'string' || expectedHash !== item.sha256) throw new Error('Skill hash mismatch'); return item; }
  async activate({ name, version, sha256, context, allowedTools, dispatcher, checkpointStore, continuation }) {
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Skill hash required');
    const skill = this.resolve(name, version, sha256); subset(skill.declaredTools, allowedTools, 'tools');
    subset(skill.declaredPermissions.scopes, context.scopes, 'scopes'); subset(skill.declaredPermissions.entitlements, context.entitlements, 'entitlements');
    if (skill.declaredPermissions.purpose !== context.purpose) throw new Error('Skill purpose mismatch');
    const governance = await decide(dispatcher, 'skill.activate', { name, version, sha256: skill.sha256 }, context);
    if (governance.outcome === 'HUMAN_APPROVAL' && checkpointStore) {
      if (!governance.approvalId) throw new Error('Missing Kognita approval ID');
      const checkpointId = randomUUID(); const createdAt = new Date().toISOString();
      const { workloadToken, tokenExpiresAt, ...safeContext } = context;
      const args = { name, version, sha256: skill.sha256 };
      await checkpointStore.save({ checkpointId, runId: context.runId, sessionId: context.sessionId ?? context.runId, agentId: context.agentId, ...governance, toolName: 'skill.activate', toolArgs: args, argumentsHash: argumentsHash(args), citations: governance.citations, evolveWording: governance.evolveBoundary, status: 'pending', createdAt, updatedAt: createdAt, expiresAt: governance.expiresAt ?? null, resumePayload: { kind: 'skill', context: safeContext, allowedTools, ...(continuation ? { continuation } : {}) } });
      return { status: 'suspended', checkpointId, ...governance };
    }
    return governance.outcome === 'ALLOW' ? { status: 'activated', skill, ...governance } : { status: governance.outcome === 'HUMAN_APPROVAL' ? 'suspended' : 'blocked', ...governance };
  }
  async resumeActivation(checkpointId, { checkpointStore, approvalAdapter, workloadToken, approval, complete = true }) {
    const record = await checkpointStore.get(checkpointId);
    if (!record || !['pending', 'approved'].includes(record.status) || record.toolName !== 'skill.activate' || record.resumePayload?.kind !== 'skill') throw new Error('Invalid skill checkpoint');
    const context = { ...record.resumePayload.context, workloadToken };
    token(context);
    const skill = this.resolve(record.toolArgs.name, record.toolArgs.version, record.toolArgs.sha256);
    subset(skill.declaredTools, record.resumePayload.allowedTools, 'tools');
    subset(skill.declaredPermissions.scopes, context.scopes, 'scopes'); subset(skill.declaredPermissions.entitlements, context.entitlements, 'entitlements');
    if (skill.declaredPermissions.purpose !== context.purpose) throw new Error('Skill purpose mismatch');
    const request = { approvalId: record.approvalId, approval, decisionId: record.decisionId, evidenceId: record.evidenceId, runId: record.runId, agentId: record.agentId, toolName: record.toolName, argumentsHash: argumentsHash(record.toolArgs) };
    const verified = await approvalAdapter.verify(request, context);
    for (const key of ['approvalId', 'decisionId', 'evidenceId', 'runId', 'agentId', 'toolName', 'argumentsHash']) if (String(verified?.[key]) !== String(request[key])) throw new Error('Kognita approval mismatch');
    if (['denied', 'expired', 'cancelled'].includes(verified.status)) { await checkpointStore.markClosed(checkpointId, verified.status, {}); throw new Error(`Approval ${verified.status}`); }
    if (verified.approved !== true || typeof verified.approver !== 'string' || !verified.approver.trim()) throw new Error('Kognita did not verify the approval');
    await checkpointStore.claimResuming(checkpointId);
    if (complete) await checkpointStore.markResumed(checkpointId, { decisionId: record.decisionId, evidenceId: record.evidenceId });
    return { status: 'activated', skill, decisionId: record.decisionId, evidenceId: record.evidenceId, citations: record.citations, outcome: 'ALLOW', evolveBoundary: outcomeToBoundary('ALLOW') };
  }

}
