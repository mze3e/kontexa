import { createHash } from 'node:crypto';
import { validateUrl, rejectCredentials, contextHeaders, references, request } from './common.js';
import { normalizeOutcome, strongestOutcome, outcomeToBoundary } from './evolve.js';
export class GovernedToolError extends Error { constructor(message, details = {}) { super(message); this.name = 'GovernedToolError'; Object.assign(this, details); } }
function canonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  throw new TypeError('Arguments must be JSON values');
}
export function argumentsHash(args) { return createHash('sha256').update(canonical(args)).digest('hex'); }
function normalizeApprovalId(value) { if (value === undefined || value === null) return undefined; if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value); if (typeof value === 'string' && value.trim()) return value; throw new TypeError('Invalid approval ID'); }
export class GovernedToolDispatcher {
  constructor(config = {}) {
    rejectCredentials(config);
    try { this.url = validateUrl(config.proxyUrl); } catch (cause) { throw new GovernedToolError('Invalid Kognita proxy configuration', { cause }); }
    this.timeoutMs = config.timeoutMs ?? 10000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) throw new TypeError('Invalid timeout');
    this.handlers = new Map();
  }
  register(name, handler, profileHash, validate) { if (typeof name !== 'string' || !name || typeof handler !== 'function') throw new TypeError('Invalid tool registration'); if (this.handlers.has(name)) throw new Error('Duplicate tool registration'); this.handlers.set(name, { handler, profileHash, validate }); }
  async dispatch({ toolName, args, context, approval, onDecision, beforeHandler }) {
    if (typeof toolName !== 'string' || !toolName || !context?.agentId || !context?.runId) throw new GovernedToolError('Tool and run identity are required');
    this.handlers.get(toolName)?.validate?.(args, context);
    let hash;
    try { args = structuredClone(args); hash = argumentsHash(args); const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } }; freeze(args); } catch (cause) { throw new GovernedToolError('Invalid tool arguments', { cause }); }
    const profileHash = this.handlers.get(toolName)?.profileHash;
    let data, refs, outcome;
    try {
      const response = await request(`${this.url}/v1/decide`, { method: 'POST', headers: { 'content-type': 'application/json', ...contextHeaders(context) }, body: JSON.stringify({ toolName, arguments: args, argumentsHash: hash, ...(profileHash ? { profileHash } : {}), ...context, ...(approval ? { approval } : {}) }) }, this.timeoutMs);
      if (!response.ok) throw new Error(`Proxy returned HTTP ${response.status}`);
      data = await response.json(); refs = references(data);
      outcome = data.outcomes === undefined ? normalizeOutcome(data.outcome) : strongestOutcome([data.outcome, ...data.outcomes]);
    } catch (cause) { throw new GovernedToolError('Kognita decision failed', { cause }); }
    const governance = { ...refs, outcome, evolveBoundary: outcomeToBoundary(outcome) };
    if (approval && outcome === 'ALLOW') {
      const verified = data.approval;
      if (!verified || verified.approved !== true || typeof verified.approver !== 'string' || !verified.approver.trim() || verified.decisionId !== approval.decisionId || verified.evidenceId !== approval.evidenceId || verified.runId !== context.runId || verified.agentId !== context.agentId || verified.toolName !== toolName || verified.argumentsHash !== hash) throw new GovernedToolError('Kognita did not verify the approval', governance);
    }
    if (onDecision) onDecision(governance);
    if (outcome === 'DENY' || outcome === 'ESCALATE') throw new GovernedToolError(`Tool ${outcome.toLowerCase()}`, governance);
    if (outcome === 'HUMAN_APPROVAL') return { status: 'suspended', ...governance, checkpoint: { decisionId: refs.decisionId, evidenceId: refs.evidenceId, agentId: context.agentId, runId: context.runId, toolName, argumentsHash: hash, profileHash, approvalId: normalizeApprovalId(data.approvalId ?? data.approval?.approvalId), expiresAt: data.expiresAt ?? data.approval?.expiresAt, requestedAt: new Date().toISOString() } };
    const handler = this.handlers.get(toolName)?.handler;
    if (!handler) throw new GovernedToolError('Tool is not registered', governance);
    if (beforeHandler) await beforeHandler();
    let result; try { result = await handler(args, context); } catch (error) { const message = String(error?.message ?? 'Tool failed').replace(/(?:[A-Za-z]:\\|\/)(?:[^\s:]+[\/\\])*[^\s:]*/g, '[path]'); throw new GovernedToolError(message, { ...governance, handlerFailed: true }); }
    return { status: 'executed', result, ...governance };
  }
}
