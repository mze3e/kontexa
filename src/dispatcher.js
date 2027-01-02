import { mountedCall, confirmedRefusal, confirmedNotStarted } from './kognos.js';
import { createHash, randomUUID } from 'node:crypto';
import { bearer, headerText, validateUrl, rejectCredentials, contextHeaders, references, request } from './common.js';
import { statedOutcomes, strongestOutcome, outcomeToBoundary } from './evolve.js';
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
// Runs registered tools, each after a decision. A subclass says who decides: it has a mode, 'kognita' or 'local',
// a fork() with the same rules and no tools, and a decision().
export class ToolDispatcher {
  get mode() { throw new TypeError('A tool connection must state its mode'); }
  approvalUsed() {}
  constructor(config = {}) {
    this.timeoutMs = config.timeoutMs ?? 10000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) throw new TypeError('Invalid timeout');
    this.handlers = new Map();
  }
  register(name, handler, profileHash, validate, normalize, binding = {}) { if (typeof name !== 'string' || !name || typeof handler !== 'function') throw new TypeError('Invalid tool registration'); if (this.handlers.has(name)) throw new Error('Duplicate tool registration'); this.handlers.set(name, { handler, profileHash, validate, normalize, requiredPermissions: binding.requiredPermissions ?? handler.requiredPermissions, requiredScopes: binding.requiredScopes ?? handler.requiredScopes, ...binding }); }
  async dispatch({ toolName, args, context, approval, onDecision, beforeHandler, onNotStarted, onRefusal, onHandlerStart }) {
    if (typeof toolName !== 'string' || !toolName || !context?.agentId || !context?.runId) throw new GovernedToolError('Tool and run identity are required');
    const keys = ['runId', 'sessionId', 'agentId', 'useCase', 'workloadToken', 'purpose', 'subject', 'location', 'principalId', 'lineage', 'rootRunId', 'scopes', 'entitlements', 'permissions', 'skill', 'profileHash'];
    const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
    // Copied once, so that the approval that was checked is the one that is used.
    try { approval = approval && structuredClone(approval); } catch { throw new GovernedToolError('Invalid approval'); }
    try { context = freeze(structuredClone(Object.fromEntries(keys.filter(key => Object.hasOwn(context, key)).map(key => [key, context[key]])))); args = this.handlers.get(toolName)?.normalize?.(args, context) ?? args; this.handlers.get(toolName)?.validate?.(args, context); } catch { throw new GovernedToolError('Invalid tool arguments or context', { validationFailed: true }); }
    if (context.profileHash && this.handlers.get(toolName)?.bindingType !== 'remote' && this.handlers.get(toolName)?.profileHash !== context.profileHash) throw new GovernedToolError('Tool sandbox profile mismatch');
    let hash;
    try { args = structuredClone(args); hash = argumentsHash(args); freeze(args); } catch (cause) { throw new GovernedToolError('Invalid tool arguments', { validationFailed: true }); }
    const profileHash = this.handlers.get(toolName)?.profileHash;
    const invoke = mountedCall(this.handlers.get(toolName)?.handler, toolName);
    if (invoke) {
      if (this.mode !== 'kognita') throw new GovernedToolError('Invalid mounted call');
      // Claim mutating work before sending it. Reads can wait for release.
      const mutating = toolName === 'propose' || toolName === 'apply_proposal';
      if (beforeHandler && mutating) await beforeHandler();
      const metadata = freeze({ argumentsHash: hash, ...(approval ? {
        approvalId: normalizeApprovalId(approval.approvalId), idempotencyKey: approval.idempotencyKey,
        decisionId: approval.decisionId, evidenceId: approval.evidenceId
      } : {}) });
      let result;
      try {
        result = await invoke(args, freeze({ ...context, governance: metadata }));
      } catch (error) {
        if (mutating && (confirmedNotStarted(error) || confirmedRefusal(error))) onRefusal?.();
        if (mutating && confirmedNotStarted(error)) onNotStarted?.();
        if (!error.governanceOutcome) {
          // An ambiguous write must stop the continuation until reconciled.
          if (mutating) throw new GovernedToolError('Kognos write outcome unknown. Reconcile before retrying.');
          // Recoverable failures allow subsequent tools to run. Claim first.
          if (beforeHandler) await beforeHandler();
          throw new GovernedToolError('Kognos MCP request failed', { handlerFailed: true });
        }
        const outcome = error.governanceOutcome;
        const decision = { outcome, evolveBoundary: outcomeToBoundary(outcome),
          decisionId: error.decisionId, evidenceId: error.evidenceId, citations: error.citations };
        if (outcome !== 'HUMAN_APPROVAL') {
          if (onDecision && decision.decisionId && decision.evidenceId) onDecision(decision);
          throw new GovernedToolError(error.message, decision);
        }
        references(decision);
        if (!error.approvalId) throw new GovernedToolError('Missing proxy approval ID', decision);
        if (onDecision) onDecision(decision);
        return { status: 'suspended', ...decision, checkpoint: {
          decisionId: decision.decisionId, evidenceId: decision.evidenceId,
          agentId: context.agentId, runId: context.runId, toolName, argumentsHash: hash,
          profileHash, approvalId: error.approvalId, expiresAt: error.expiresAt,
          requestedAt: new Date().toISOString()
        } };
      }
      const governance = result?.result?._meta?.governance;
      const refs = references(governance);
      const outcome = strongestOutcome([governance.outcome, ...statedOutcomes(governance)]);
      const decision = { ...refs, outcome, evolveBoundary: outcomeToBoundary(outcome) };
      if (outcome !== 'ALLOW') throw new GovernedToolError('Proxy did not release the tool', decision);
      if (beforeHandler && !mutating) await beforeHandler();
      if (onDecision) onDecision(decision);
      return { status: 'executed', result, ...decision };
    }
    let data, refs, outcome;
    try {
      data = await this.decision({ toolName, args, hash, context, profileHash, approval }); refs = references(data);
      outcome = strongestOutcome([data.outcome, ...statedOutcomes(data)]);
    } catch (cause) { throw new GovernedToolError(this.mode === 'local' ? 'Local decision failed' : 'Kognita decision failed', { cause }); }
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
    if (approval) await this.approvalUsed(approval);
    // The handler is about to run only once approval consumption has actually succeeded.
    onHandlerStart?.();
    const metadata = freeze({ ...governance, argumentsHash: hash, ...(approval ? { approval: structuredClone(approval), approvalId: approval.approvalId, idempotencyKey: approval.idempotencyKey } : {}) });
    const handlerContext = freeze({ ...context, governance: metadata });
    let result; try { result = await handler(args, handlerContext); } catch (error) { if (error.governanceOutcome) { const proxyOutcome = error.governanceOutcome; const proxyGovernance = { ...governance, ...(error.decisionId ? { decisionId: error.decisionId } : {}), ...(error.evidenceId ? { evidenceId: error.evidenceId } : {}), outcome: proxyOutcome, evolveBoundary: outcomeToBoundary(proxyOutcome) }; if (proxyOutcome === 'HUMAN_APPROVAL') return { status: 'suspended', ...proxyGovernance, checkpoint: { decisionId: proxyGovernance.decisionId, evidenceId: proxyGovernance.evidenceId, agentId: context.agentId, runId: context.runId, toolName, argumentsHash: hash, profileHash, approvalId: normalizeApprovalId(error.approvalId ?? data.approvalId ?? data.approval?.approvalId ?? data.approval_id), expiresAt: error.expiresAt ?? data.expiresAt ?? data.approval?.expiresAt, requestedAt: new Date().toISOString() } }; throw new GovernedToolError(`Tool ${proxyOutcome.toLowerCase()}`, proxyGovernance); }
      // A non-delegated write with an unknown outcome must stop the run until reconciled, not be retried as a recoverable handler failure.
      if (error.writeOutcomeUnknown) throw new GovernedToolError('Kognos write outcome unknown. Reconcile before retrying.', governance);
      const message = String(error?.message ?? 'Tool failed').replace(/(?:[A-Za-z]:\\|\/)(?:[^\s:]+[\/\\])*[^\s:]*/g, '[path]'); throw new GovernedToolError(message, { ...governance, handlerFailed: true }); }
    return { status: 'executed', result, ...governance };
  }
}
export class GovernedToolDispatcher extends ToolDispatcher {
  constructor(config = {}) {
    rejectCredentials(config); super(config);
    try { this.url = validateUrl(config.proxyUrl); } catch (cause) { throw new GovernedToolError('Invalid Kognita proxy configuration', { cause }); }
  }
  get mode() { return 'kognita'; }
  fork() { return new GovernedToolDispatcher({ proxyUrl: this.url, timeoutMs: this.timeoutMs }); }
  async decision({ toolName, args, hash, context, profileHash, approval }) {
    const response = await request(`${this.url}/v1/decide`, { method: 'POST', headers: { 'content-type': 'application/json', ...contextHeaders({ ...context, workloadToken: undefined }), ...(context.workloadToken ? { Authorization: bearer(context.workloadToken) } : {}) }, body: JSON.stringify({ ...Object.fromEntries(Object.entries(context).filter(([key]) => key !== 'workloadToken')), toolName, arguments: args, argumentsHash: hash, ...(profileHash ? { profileHash } : {}), ...(approval ? { approval } : {}) }) }, this.timeoutMs);
    if (!response.ok) throw new Error(`Proxy returned HTTP ${response.status}`);
    return response.json();
  }
}

// Only a complete refusal from the proxy that names one pending approval is a hold. Anything else stays uncertain.
function heldCall(response, data, id) {
  const hold = data?.error?.data;
  if (response.status !== 403 || data.id !== id || data.jsonrpc !== '2.0' || Object.hasOwn(data, 'result') ||
      data.error.code !== -32003 || data.error.message !== 'HUMAN_APPROVAL' || hold?.outcome !== 'HUMAN_APPROVAL' ||
      typeof hold.approvalId !== 'string' || !/^[1-9][0-9]*$/.test(hold.approvalId) ||
      typeof hold.expiresAt !== 'string' || !Number.isFinite(Date.parse(hold.expiresAt)) ||
      strongestOutcome(statedOutcomes(hold)) !== 'HUMAN_APPROVAL') return null;
  return { ...references(hold), outcome: 'HUMAN_APPROVAL', evolveBoundary: outcomeToBoundary('HUMAN_APPROVAL'),
    approvalId: hold.approvalId, expiresAt: hold.expiresAt };
}

// Explicit allowlist. No local handlers and no decision-then-execute fallback.
export class KognitaMcpDispatcher extends ToolDispatcher {
  #delegationId;
  #endpoint;
  #allowed = new Set();
  get mode() { return 'kognita'; }
  get delegationId() { return this.#delegationId; }
  get endpoint() { return this.#endpoint; }
  constructor(config) {
    super(config);
    rejectCredentials(config);
    const url = new URL(validateUrl(config.proxyUrl));
    if (url.pathname !== '/mcp' || (url.protocol !== 'https:' &&
        !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new TypeError('Invalid MCP proxy endpoint');
    if (!Array.isArray(config.tools) || !config.tools.length || typeof config.delegationId !== 'string' ||
        !config.delegationId.trim() || /[\r\n]/.test(config.delegationId)) throw new TypeError('Invalid delegated MCP configuration');
    this.#endpoint = url.href;
    this.#delegationId = config.delegationId;
    for (const name of config.tools) {
      if (!/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)?$/.test(name) || typeof name !== 'string') throw new TypeError('Invalid proxy tool');
      this.#allowed.add(name);
      const profile = argumentsHash([this.#endpoint, this.#delegationId, name]);
      super.register(name, () => { throw new Error('Proxy dispatch required'); }, profile, undefined, undefined, { bindingType: 'remote' });
    }
  }
  fork() { throw new GovernedToolError("Nested proxy delegation unavailable"); }
  async decision() { throw new GovernedToolError("Separate decision calls unavailable"); }
  register() { throw new Error('Local handlers cannot join the MCP dispatcher'); }
  async dispatch({ toolName, args, context, beforeHandler, onDecision }) {
    const entry = this.handlers.get(toolName);
    if (!this.#allowed.has(toolName) || !entry || entry.profileHash !== argumentsHash([this.#endpoint, this.#delegationId, toolName]))
      throw new GovernedToolError('Tool not registered');
    const headers = { agent_name: context.agentId, principal: context.principalId, purpose: context.purpose,
      run_id: context.runId, delegation_id: this.#delegationId, agent_credential: context.workloadToken,
      'content-type': 'application/json', 'x-kognita-governance': 'required' };
    if (Object.values(headers).some(v => typeof v !== 'string' || !v.trim() || /[\r\n]/.test(v)))
      throw new GovernedToolError('Incomplete MCP identity');
    bearer(context.workloadToken);
    for (const [name, value] of Object.entries(headers)) if (name !== 'agent_credential') headerText(value, name);
    rejectCredentials(args);
    const id = randomUUID();
    const body = JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id, params: { name: toolName, arguments: args } });
    let hash;
    try { hash = argumentsHash(args); } catch (cause) { throw new GovernedToolError('Invalid tool arguments', { validationFailed: true }); }
    if (beforeHandler) await beforeHandler();
    try {
      const response = await request(this.#endpoint, { method: 'POST', headers, body }, this.timeoutMs);
      const data = await response.json();
      const hold = heldCall(response, data, id);
      if (hold) {
        // Kognita states that the call waits, so the tool host was not reached.
        const { approvalId, expiresAt, ...decision } = hold;
        onDecision?.(decision);
        return { status: 'suspended', ...decision, checkpoint: { decisionId: decision.decisionId, evidenceId: decision.evidenceId,
          agentId: context.agentId, runId: context.runId, toolName, argumentsHash: hash, profileHash: entry.profileHash,
          approvalId, expiresAt, requestedAt: new Date().toISOString() } };
      }
      if (response.status !== 200 || data.id !== id || data.jsonrpc !== '2.0' || Object.hasOwn(data, 'error') ||
          data.result?.isError) throw new Error();
      const governance = data.result?._meta?.governance;
      const outcome = strongestOutcome([governance.outcome, ...statedOutcomes(governance)]);
      if (outcome !== 'ALLOW') throw new Error();
      const refs = references(governance);
      const decision = { ...refs, outcome, evolveBoundary: outcomeToBoundary(outcome) };
      onDecision?.(decision);
      return { ...decision, status: 'executed', result: data.result };
    } catch { throw new GovernedToolError('MCP execution withheld or uncertain. Reconcile before retrying.'); }
  }
}
