// Kontexa running alone, with no Kognita. Its limits are a fixed tool list, the step cap and human approval.
// What it records is a run log. It is not evidence, and nothing here calls it that.
import { randomUUID } from 'node:crypto';
import { keyName, readKey, rejectCredentials, request, validateUrl } from './common.js';
import { ModelClient } from './gateway.js';
import { ToolDispatcher } from './dispatcher.js';
import { InMemoryCheckpointStore } from './checkpoints.js';

const BINDING = ['decisionId', 'evidenceId', 'runId', 'agentId', 'toolName', 'argumentsHash'];
// The runtime needs a value in every reference. This one says what it is.
const localReferences = rule => ({ decisionId: `local:${randomUUID()}`, evidenceId: `not-evidence:${randomUUID()}`, citations: [rule] });

export class LocalModelError extends Error { constructor(message) { super(message); this.name = 'LocalModelError'; } }
export class LocalModelClient extends ModelClient {
  #env;
  constructor(config = {}) {
    super(); rejectCredentials(config);
    try { this.url = validateUrl(config.baseUrl); } catch { throw new LocalModelError('Invalid model URL'); }
    this.timeoutMs = config.timeoutMs ?? 60000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) throw new LocalModelError('Invalid timeout');
    this.apiKeyEnv = keyName(config.apiKeyEnv, this.url); this.#env = config.env ?? process.env;
  }
  get mode() { return 'local'; }
  // Errors name the status only. A provider can repeat the key in an error body.
  async #send(path, options = {}) {
    const key = readKey(this.apiKeyEnv, this.#env); let response;
    try { response = await request(`${this.url}${path}`, { ...options, headers: { ...options.headers, ...(key ? { Authorization: `Bearer ${key}` } : {}) } }, this.timeoutMs); } catch { throw new LocalModelError('Model request failed'); }
    if (!response.ok) throw new LocalModelError(`Model returned HTTP ${response.status}`);
    const text = await response.text();
    try { return JSON.parse(key ? text.split(key).join('[redacted]') : text); } catch { throw new LocalModelError('Invalid model response'); }
  }
  async complete(body) {
    rejectCredentials(body);
    const data = await this.#send('/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!Array.isArray(data?.choices) || !data.choices[0]?.message) throw new LocalModelError('Invalid completion');
    return { ...data, governance: localReferences('Local mode: model call, not governed') };
  }
  async health() { await this.#send('/models'); return true; }
}

// Keeps who approved what. Each approval is for one exact action and runs a tool at most once.
export class LocalApprovals {
  constructor({ store = new InMemoryCheckpointStore(), expiresInMs = 86400000 } = {}) {
    if (typeof store?.claimResuming !== 'function' || !Number.isSafeInteger(expiresInMs) || expiresInMs <= 0) throw new TypeError('Invalid local approvals configuration');
    this.store = store; this.expiresInMs = expiresInMs;
  }
  get mode() { return 'local'; }
  async open(binding) {
    const createdAt = new Date().toISOString();
    const record = { checkpointId: randomUUID(), kind: 'local-approval', ...Object.fromEntries(BINDING.map(key => [key, binding[key]])), status: 'pending', createdAt, updatedAt: createdAt, expiresAt: new Date(Date.now() + this.expiresInMs).toISOString() };
    await this.store.save(record);
    return { approvalId: record.checkpointId, expiresAt: record.expiresAt };
  }
  async #find(request) {
    const record = typeof request?.approvalId === 'string' ? await this.store.get(request.approvalId) : null;
    if (record?.kind !== 'local-approval' || BINDING.some(key => typeof record[key] !== 'string' || record[key] !== request[key])) throw new Error('Unknown local approval');
    return record;
  }
  async verify(request) {
    const record = await this.#find(request);
    const result = { approvalId: record.checkpointId, ...Object.fromEntries(BINDING.map(key => [key, record[key]])) };
    if (record.status === 'denied') return { ...result, approved: false, status: 'denied' };
    if (record.status === 'expired' || (['pending', 'approved'].includes(record.status) && Date.parse(record.expiresAt) <= Date.now())) return { ...result, approved: false, status: 'expired' };
    // The tool has already run, or was about to when the process stopped, so this approval is spent.
    if (['resuming', 'resumed', 'cancelled'].includes(record.status)) return { ...result, approved: false, status: 'cancelled' };
    if (record.status !== 'approved' || typeof record.resolution?.approver !== 'string' || !record.resolution.approver) throw new Error('No person has approved this action');
    return { ...result, approved: true, approver: record.resolution.approver };
  }
  async decide(request) {
    const record = await this.#find(request);
    const { approver, decision } = request;
    if (typeof approver !== 'string' || !approver.trim() || approver === record.agentId) throw new Error('A named person must decide');
    if (!['approve', 'deny'].includes(decision)) throw new TypeError('Invalid decision');
    if (Date.parse(record.expiresAt) <= Date.now()) throw new Error('Approval expired');
    if (record.status === 'pending') await (decision === 'approve' ? this.store.markApproved(record.checkpointId, { approver }) : this.store.markClosed(record.checkpointId, 'denied', { approver }));
    // The same answer can be repeated after a crash between this record and the checkpoint.
    else if (record.resolution?.approver !== approver || record.status !== { approve: 'approved', deny: 'denied' }[decision]) throw new Error('Approval is already decided');
    return { approvalId: record.checkpointId, ...Object.fromEntries(BINDING.map(key => [key, record[key]])), decision, approver, accepted: true };
  }
  async use(approvalId) { await this.store.claimResuming(approvalId); await this.store.markResumed(approvalId, {}); }
}

function names(value, field) {
  if (!Array.isArray(value) || value.some(name => typeof name !== 'string' || !name.trim()) || new Set(value).size !== value.length) throw new TypeError(`${field} must be a list of different tool names`);
  return Object.freeze([...value]);
}
// Anything not named in a list is refused. Skills, routines and delegation use the names skill.activate,
// routine.trigger and agent.delegate.
export class LocalToolDispatcher extends ToolDispatcher {
  constructor(config = {}) {
    super(config); rejectCredentials(config);
    this.alwaysDo = names(config.alwaysDo ?? [], 'alwaysDo'); this.askFirst = names(config.askFirst ?? [], 'askFirst');
    if (this.askFirst.some(name => this.alwaysDo.includes(name))) throw new TypeError('A tool cannot be in both alwaysDo and askFirst');
    this.approvals = config.approvals ?? new LocalApprovals();
    if (!(this.approvals instanceof LocalApprovals)) throw new TypeError('Local approvals required');
  }
  get mode() { return 'local'; }
  fork() { return new LocalToolDispatcher({ alwaysDo: this.alwaysDo, askFirst: this.askFirst, approvals: this.approvals, timeoutMs: this.timeoutMs }); }
  async decision({ toolName, hash, context, approval }) {
    if (!this.alwaysDo.includes(toolName) && !this.askFirst.includes(toolName)) return { ...localReferences('Local tool list: Never do'), outcome: 'DENY' };
    if (approval) {
      const verified = await this.approvals.verify({ approvalId: approval.approvalId, decisionId: approval.decisionId, evidenceId: approval.evidenceId, runId: context.runId, agentId: context.agentId, toolName, argumentsHash: hash });
      if (verified.approved !== true) throw new Error(`Approval ${verified.status}`);
      return { ...localReferences(`Local tool list: Ask first, approved by ${verified.approver}`), outcome: 'ALLOW', approval: verified };
    }
    if (this.alwaysDo.includes(toolName)) return { ...localReferences('Local tool list: Always do'), outcome: 'ALLOW' };
    const refs = localReferences('Local tool list: Ask first');
    return { ...refs, outcome: 'HUMAN_APPROVAL', ...await this.approvals.open({ ...refs, runId: context.runId, agentId: context.agentId, toolName, argumentsHash: hash }) };
  }
  approvalUsed(approval) { return this.approvals.use(approval.approvalId); }
}
