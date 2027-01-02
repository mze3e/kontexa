import { randomUUID, createHash } from 'node:crypto';
import { ToolDispatcher } from './dispatcher.js';
import { createEnvironmentProfile, validateEgressUrl } from './sandbox.js';
import { bearer, contextHeaders, keyName, readKey } from './common.js';
import { localToken } from './step5-common.js';
import { scrubSecrets } from './secrets.js';

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const FIRM_BRAIN_TOOLS = Object.freeze(['whoami', 'get_truth_map', 'get_context_pack', 'get_playbook', 'resolve_source', 'get_passage', 'list_signals_since', 'propose', 'health']);
// Without Kognita nobody can approve a proposal. An agent stores its own note instead, and Kognos marks it unverified.
export const DIRECT_BRAIN_TOOLS = Object.freeze([...FIRM_BRAIN_TOOLS.filter(name => name !== 'propose'), 'remember']);
const schemas = {
  remember: [{ title: { type: 'string' }, text: { type: 'string' }, source: { type: ['string', 'null'] }, expires_at: { type: ['string', 'null'] }, replaces: { type: ['string', 'null'] } }, ['title', 'text']],
  whoami: [{}, []], get_truth_map: [{}, []], health: [{}, []],
  get_context_pack: [{ purpose: { type: 'string' }, entity: { type: ['string', 'null'] }, query: { type: ['string', 'null'] }, query_vector: { type: ['array', 'null'], items: { type: 'number' } }, limit: { type: 'integer' }, as_of_valid: { type: ['string', 'null'] }, as_of_recorded: { type: ['string', 'null'] }, rrf_k: { type: 'number' }, text_weight: { type: 'number' }, vector_weight: { type: 'number' } }, []],
  get_playbook: [{ key: { type: 'string' } }, ['key']], resolve_source: [{ question_class: { type: 'string' } }, ['question_class']],
  get_passage: [{ ref: { type: 'string' }, mode: { type: 'string', enum: ['read', 'grep'] }, query: { type: ['string', 'null'] }, as_of_valid: { type: ['string', 'null'] }, as_of_recorded: { type: ['string', 'null'] } }, ['ref']],
  list_signals_since: [{ cursor: { type: ['string', 'null'] }, limit: { type: 'integer' } }, []],
  propose: [{ kind: { type: 'string', enum: ['working', 'relationship', 'institutional', 'verified_fact'] }, payload: { type: 'object' } }, ['kind', 'payload']]
};
schemas.apply_proposal = [{ ...schemas.propose[0], proposal_id: { type: 'string' } }, ['kind', 'payload', 'proposal_id']];
function validateProposal(args, limit) {
  if (!args || Object.keys(args).some(key => !['kind', 'payload'].includes(key)) || !['working', 'relationship', 'institutional', 'verified_fact'].includes(args?.kind) || !args.payload || Object.getPrototypeOf(args.payload) !== Object.prototype) throw new TypeError('Invalid memory proposal');
  const visit = value => { if (value && typeof value === 'object') { if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError('Invalid memory proposal'); for (const [key, item] of Object.entries(value)) { if (/^(?:direct.?write|bypass|write.?through|commit|sync|delete)$/i.test(key)) throw new TypeError('Invalid memory proposal'); visit(item); } } else if (!['string', 'number', 'boolean'].includes(typeof value) && value !== null) throw new TypeError('Invalid memory proposal'); else if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Invalid memory proposal'); };
  visit(args.payload); if (Buffer.byteLength(JSON.stringify(args.payload)) > limit) throw new TypeError('Memory proposal exceeds limit');
}
function validateArgs(name, args, context, limit) {
  if (!args || Object.getPrototypeOf(args) !== Object.prototype) throw new TypeError('Invalid tool arguments');
  const [properties, required] = schemas[name];
  if (Object.keys(args).some(k => !Object.hasOwn(properties, k)) || required.some(k => !Object.hasOwn(args, k))) throw new TypeError('Invalid tool arguments');
  for (const [key, value] of Object.entries(args)) {
    const spec = properties[key]; const types = Array.isArray(spec.type) ? spec.type : [spec.type];
    const valid = types.some(type => type === 'null' ? value === null : type === 'array' ? Array.isArray(value) : type === 'object' ? value && Object.getPrototypeOf(value) === Object.prototype : type === 'integer' ? Number.isSafeInteger(value) : type === 'number' ? typeof value === 'number' && Number.isFinite(value) : typeof value === type);
    if (!valid || (spec.enum && !spec.enum.includes(value)) || (typeof value === 'string' && !value.trim()) || (key === 'query_vector' && value !== null && !value.every(n => typeof n === 'number' && Number.isFinite(n))) || (['limit', 'rrf_k'].includes(key) && (!Number.isSafeInteger(value) || value <= 0 || value > 10000)) || (['text_weight', 'vector_weight'].includes(key) && (value < 0 || value > 1))) throw new TypeError('Invalid tool arguments');
  }
  if (name === 'get_context_pack' && args.purpose !== undefined && args.purpose !== context.purpose) throw new TypeError('Purpose mismatch');
  if (name === 'propose' || name === 'apply_proposal') validateProposal({kind: args.kind, payload: args.payload}, limit);
}
function citations(result) {
  const values = [result?.structuredContent, result];
  for (const item of Array.isArray(result?.content) ? result.content : []) if (item?.type === 'text' && typeof item.text === 'string') { try { values.push(JSON.parse(item.text)); } catch {} }
  const found = [], seen = new Set();
  for (const value of values) for (const citation of Array.isArray(value?.citations) ? value.citations : []) {
    const normalized = typeof citation === 'string' ? citation : citation && typeof citation.ref === 'string' ? { ref: citation.ref } : null;
    if (normalized && !seen.has(JSON.stringify(normalized))) { seen.add(JSON.stringify(normalized)); found.push(normalized); }
  }
  return found;
}
const GOVERNANCE_ORDER = ['DENY', 'ESCALATE', 'HUMAN_APPROVAL', 'ALLOW'];
function knownOutcome(value) {
  if (typeof value !== 'string') return null;
  const outcome = value.trim().toUpperCase();
  return GOVERNANCE_ORDER.includes(outcome) ? outcome : null;
}
function envelopeOutcomes(envelope) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return [{ source: envelope, outcome: 'DENY' }];
  const found = [];
  for (const key of ['outcome', 'decision', 'status']) if (envelope[key] !== undefined) found.push({ source: envelope, outcome: knownOutcome(envelope[key]) ?? 'DENY' });
  if (envelope.outcomes !== undefined) {
    if (!Array.isArray(envelope.outcomes) || envelope.outcomes.length === 0) found.push({ source: envelope, outcome: 'DENY' });
    else for (const item of envelope.outcomes) found.push({ source: envelope, outcome: knownOutcome(item) ?? 'DENY' });
  }
  if (found.length === 0) found.push({ source: envelope, outcome: 'DENY' });
  return found;
}
function collectGovernance(value, found, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (value.governance !== undefined) found.push(...envelopeOutcomes(value.governance));
  if (value._meta?.governance !== undefined) found.push(...envelopeOutcomes(value._meta.governance));
  for (const nested of [value.result, value.result?.structuredContent, value.data, value.error?.data?.governance !== undefined ? value.error.data : undefined, value.structuredContent]) collectGovernance(nested, found, seen);
  const content = Array.isArray(value.content) ? value.content : Array.isArray(value.result?.content) ? value.result.content : [];
  for (const item of content) if (item?.type === 'text' && typeof item.text === 'string') { try { collectGovernance(JSON.parse(item.text), found, seen); } catch {} }
}
// Locations that carried an outcome before the governance envelope. Only exact blocking values count,
// so a tool's own JSON is never read as an unknown outcome and never as an ALLOW.
function legacyOutcomes(value) {
  const found = [];
  const read = (source, keys) => { for (const key of keys) if (source && typeof source === 'object' && ['DENY', 'ESCALATE', 'HUMAN_APPROVAL'].includes(source[key])) found.push({ source, outcome: source[key] }); };
  read(value?.data, ['outcome', 'decision', 'status']);
  for (const item of Array.isArray(value?.result?.content) ? value.result.content : []) if (item?.type === 'text' && typeof item.text === 'string') {
    let parsed; try { parsed = JSON.parse(item.text); } catch { continue; }
    read(parsed?.data, ['outcome']); read(parsed?.error?.data, ['outcome']);
  }
  return found;
}
function kognitaProxyOutcome(value) {
  const data = value?.error?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.outcome === undefined) return null;
  return { source: data, outcome: knownOutcome(data.outcome) ?? 'DENY' };
}
function knownId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && value.trim()) return value;
  return undefined;
}
function proxyReference(value, camel, snake) {
  const data = value?.error?.data;
  const sources = [value?.error?.data, value?.governance, value?.result?.governance, value?._meta?.governance];
  for (const source of sources) {
    const found = knownId(source?.[camel]) ?? knownId(source?.[snake]);
    if (found) return found;
  }
  if (camel === 'approvalId') {
    for (const check of Array.isArray(data?.checks) ? data.checks : []) {
      const found = knownId(check?.approval_id) ?? knownId(check?.approvalId);
      if (found) return found;
    }
  }
  return undefined;
}
function governanceOutcome(value, status, accessToken) {
  const found = [];
  collectGovernance(value, found);
  found.push(...legacyOutcomes(value));
  const proxy = kognitaProxyOutcome(value);
  if (proxy) found.push(proxy);
  const httpOutcome = ({ 403: 'DENY', 409: 'ESCALATE', 202: 'HUMAN_APPROVAL' })[status];
  if (httpOutcome && !proxy) found.push({ source: value?.error?.data ?? value, outcome: httpOutcome, http: true });
  found.sort((a, b) => GOVERNANCE_ORDER.indexOf(a.outcome) - GOVERNANCE_ORDER.indexOf(b.outcome));
  const selected = found[0];
  if (selected && selected.outcome !== 'ALLOW') {
    const error = new Error(`Tool ${selected.outcome.toLowerCase()}`); error.governanceOutcome = selected.outcome;
    // A bare HTTP status has no envelope of its own, so its approval ID may sit in the result.
    const nested = selected.http ? [value?.result, value?.result?.structuredContent].find(item => knownId(item?.approvalId) ?? knownId(item?.approval_id)) : undefined;
    // Kognita 0.9.0 stores Approval.id and EvidenceEvent.id as integers. The MCP
    // denial body carries request_id and citations; those are not those IDs.
    const approvalId = knownId(selected.source?.approvalId) ?? knownId(selected.source?.approval_id) ?? proxyReference(value, 'approvalId', 'approval_id') ?? knownId(nested?.approvalId) ?? knownId(nested?.approval_id);
    const decisionId = knownId(selected.source?.decisionId) ?? knownId(selected.source?.decision_id) ?? proxyReference(value, 'decisionId', 'decision_id');
    const evidenceId = knownId(selected.source?.evidenceId) ?? knownId(selected.source?.evidence_id) ?? proxyReference(value, 'evidenceId', 'evidence_id');
    const expiresAt = selected.source?.expiresAt ?? value?.error?.data?.expiresAt ?? value?.governance?.expiresAt ?? nested?.expiresAt;
    if (Array.isArray(selected.source?.citations)) error.citations = scrubSecrets(selected.source.citations, [accessToken], { nested: true });
    if (approvalId) error.approvalId = approvalId;
    if (decisionId) error.decisionId = decisionId;
    if (evidenceId) error.evidenceId = evidenceId;
    if (expiresAt) error.expiresAt = expiresAt;
    throw error;
  }
}
// Only handlers created here can use proxy release. A binding flag supplied
// by an arbitrary registered tool must never skip its own decision.
const refusals = new WeakSet();
export const confirmedRefusal = error => refusals.has(error);
const notStarted = new WeakSet();
export const confirmedNotStarted = error => notStarted.has(error);
const mounted = new WeakMap();
export function checkMountedIdentity(dispatcher, gateway) {
  for (const { handler } of dispatcher.handlers.values()) {
    const mount = mounted.get(handler);
    if (mount && !gateway?.matchesDelegation(mount.delegationId))
      throw new TypeError('Vault and model delegation must match');
  }
}
export function mountedCall(handler, name) {
  const entry = mounted.get(handler);
  return entry?.name === name ? entry.invoke : undefined;
}
export class KognosClient {
  #delegationId;
  #env;
  // With Kognita, proxyUrl is its MCP proxy. Alone, url is the Kognos server and tokenEnv names its access token.
  constructor({ dispatcher, delegationId, allowWrites = false, proxyUrl, url: directUrl, tokenEnv, env = process.env, profile, trustedProxyOrigins = [], fetch: fetcher = globalThis.fetch }) {
    if (!(dispatcher instanceof ToolDispatcher) || typeof fetcher !== 'function') throw new TypeError('Dispatcher and fetch required');
    this.direct = dispatcher.mode === 'local'; this.tools = this.direct ? DIRECT_BRAIN_TOOLS : FIRM_BRAIN_TOOLS;
    if (this.direct ? proxyUrl !== undefined || trustedProxyOrigins.length : directUrl !== undefined || tokenEnv !== undefined) throw new TypeError(this.direct ? 'Without Kognita, give the Kognos server as url' : 'With Kognita, Kognos is reached only through proxyUrl');
    if (typeof allowWrites !== 'boolean' || (allowWrites && !delegationId)) throw new TypeError('Invalid mounted write capability');
    if (delegationId !== undefined) {
      if (this.direct || typeof delegationId !== 'string' || !delegationId.trim() || trustedProxyOrigins.length) throw new TypeError('Invalid Kognita delegation');
      this.#delegationId = delegationId;
      this.tools = Object.freeze(['whoami', 'get_context_pack', 'get_passage', ...(allowWrites ? ['propose', 'apply_proposal'] : [])]);
    }
    this.dispatcher = dispatcher; this.profile = createEnvironmentProfile(profile); const url = validateEgressUrl(this.direct ? directUrl : proxyUrl, this.profile); this.#env = env; this.tokenEnv = keyName(tokenEnv, url.href); if (url.search || url.hash || !this.direct && ![new URL(dispatcher.url).origin, ...trustedProxyOrigins.map(origin => new URL(origin).origin)].includes(url.origin)) throw new Error('Untrusted proxy URL'); this.proxyUrl = url.href; this.profileHash = createHash('sha256').update(JSON.stringify([this.profile.profileHash, url.origin + url.pathname, ...(delegationId ? [delegationId, allowWrites] : [])])).digest('hex'); this.fetch = fetcher; this.sessions = new Map(); this.activeSessions = new Set();
  }
  async call(toolName, args, context, approval) {
    if (this.direct && context) context = { ...context, workloadToken: localToken('local', context.workloadToken) };
    if (!this.tools.includes(toolName)) throw new Error('Tool is not allowed');
    if (!context?.agentId || !context?.runId || (typeof context?.workloadToken !== 'string' || !context.workloadToken.trim()) || typeof context.purpose !== 'string' || !context.purpose.trim()) throw new Error('Run identity, workload credential and purpose are required');
    // No runtime ends a direct call's run, so its session stays cached but evictable unless holdRun pins it.
    const key = JSON.stringify([context.runId, context.agentId, context.principalId ?? null]); const held = this.liveRuns?.has(key);
    try { return await this.dispatcher.dispatch({ toolName, args, context, approval }); } finally { if (!held) this.liveRuns?.delete(key); }
  }
  register() {
    for (const name of this.tools) if (this.dispatcher.handlers.has(name)) throw new Error('Duplicate tool registration');
    for (const name of this.tools) {
      const invoke = (args, context) => this.#invoke(name, args, context);
      if (this.#delegationId) mounted.set(invoke, { name, invoke, delegationId: this.#delegationId });
      this.dispatcher.register(name, invoke, this.profileHash, (args, context) => {
      if (!context?.agentId || !context?.runId || (typeof context?.workloadToken !== 'string' || !context.workloadToken.trim()) || typeof context.purpose !== 'string' || !context.purpose.trim()) throw new Error('Run identity, workload credential and purpose are required');
      validateArgs(name, args, context, this.profile.maxFileBytes);
    }, (args, context) => name === 'get_context_pack' && args.purpose === undefined ? { ...args, purpose: context.purpose } : args, { bindingType: 'remote' });
    }
    const previous = this.dispatcher.releaseRun?.bind(this.dispatcher);
    this.dispatcher.releaseRun = runId => { previous?.(runId); this.releaseRun(runId); };
  }
  proposeMemory(kind, payload, context, approval) { return this.call('propose', { kind, payload }, context, approval); }
  releaseRun(runId) { for (const key of new Set([...this.sessions.keys(), ...(this.liveRuns ?? [])])) { try { if (JSON.parse(key)[0] === runId) { this.sessions.delete(key); this.liveRuns?.delete(key); } } catch { /* ignore non-session keys */ } } }
  holdRun(runId, agentId, principalId) { this.liveRuns ??= new Set(); this.liveRuns.add(JSON.stringify([runId, agentId, principalId ?? null])); }
  async #invoke(toolName, args, context) {
    if (!context?.agentId || !context?.runId || (typeof context?.workloadToken !== 'string' || !context.workloadToken.trim()) || typeof context.purpose !== 'string' || !context.purpose.trim()) throw new Error('Run identity, workload credential and purpose are required');
    validateArgs(toolName, args, context, this.profile.maxFileBytes);
    const url = validateEgressUrl(this.proxyUrl, this.profile); const controller = new AbortController(); let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('MCP request timed out')); }, this.profile.timeoutMs); });
    try {
      return await Promise.race([timeout, (async () => {
        const id = randomUUID(); const meta = Object.fromEntries(['runId', 'sessionId', 'agentId', 'subject', 'purpose', 'location', 'principalId', 'lineage', 'rootRunId', 'scopes', 'entitlements', 'permissions'].filter(k => context[k] !== undefined).map(k => [k, context[k]])); if (context.lineage?.rootRunId) meta.rootRunId = context.lineage.rootRunId; if (this.direct && meta.lineage) meta.lineage = Object.fromEntries(Object.entries(meta.lineage).filter(([key]) => !['parentDecisionId', 'parentEvidenceId'].includes(key))); for (const key of this.direct ? ['idempotencyKey'] : ['decisionId', 'evidenceId', 'argumentsHash', 'approvalId', 'idempotencyKey']) if (context.governance?.[key] !== undefined) meta[key] = context.governance[key]; const callArgs = args; const accessToken = this.direct ? readKey(this.tokenEnv, this.#env) : context.workloadToken; const identity = this.#delegationId ? {
          agent_name: context.agentId, agent_credential: accessToken, purpose: context.purpose,
          delegation_id: this.#delegationId, run_id: context.runId,
          ...(context.principalId ? { principal: context.principalId } : {})
        } : this.direct ? {} : { ...contextHeaders({ ...context, workloadToken: undefined }), 'X-Kognita-Purpose': context.purpose }; const sessionKey = JSON.stringify([context.runId, context.agentId, context.principalId ?? null]); this.activeSessions.add(sessionKey); const sessionId = this.sessions.get(sessionKey); const response = await this.fetch(url.href, { method: 'POST', redirect: 'error', signal: controller.signal, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': MCP_PROTOCOL_VERSION, ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}), ...identity, ...(accessToken && !this.#delegationId ? { Authorization: bearer(accessToken) } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: toolName, arguments: callArgs, _meta: meta } }) });
        if (response.status === 404) { this.sessions.delete(sessionKey); this.liveRuns?.delete(sessionKey); } else { const session = response.headers.get('mcp-session-id'); if (session) { this.sessions.delete(sessionKey); this.sessions.set(sessionKey, session); this.liveRuns ??= new Set(); this.liveRuns.add(sessionKey); while (this.sessions.size > 64) { const oldest = [...this.sessions.keys()].find(key => !this.activeSessions.has(key) && !this.liveRuns.has(key)); if (!oldest) break; this.sessions.delete(oldest); } } }
        let size = 0; const chunks = []; if (response.body) for await (const chunk of response.body) { size += chunk.length; if (size > this.profile.maxOutputBytes) throw new Error('MCP response exceeds limit'); chunks.push(Buffer.from(chunk)); }
        let data; const raw = Buffer.concat(chunks).toString('utf8'); try { if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) { const messages = raw.split(/\r?\n\r?\n/).map(event => event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')).filter(Boolean).map(JSON.parse); data = messages.find(message => message.id === id); } else data = JSON.parse(raw); } catch { governanceOutcome(undefined, response.status); throw new Error('Invalid MCP response'); }
        const detail = data?.error?.data;
        const bound = this.#delegationId && data?.jsonrpc === '2.0' && data.id === id &&
          !Object.hasOwn(data, 'result') && knownId(detail?.decisionId) && knownId(detail?.evidenceId);
        const rejected = response.status === 403 && data?.error?.code === -32003 &&
          detail?.outcome === 'DENY' && detail.credentialRejected === true;
        const cancelled = response.status === 502 && data?.error?.code === -32002 &&
          detail?.writeNotStarted === true && !Object.hasOwn(detail, "outcome");
        if (bound && (rejected || cancelled)) {
          const error = Object.assign(new Error('Mounted write did not start'), {
            governanceOutcome: 'DENY', decisionId: knownId(detail.decisionId), evidenceId: knownId(detail.evidenceId),
            ...(Array.isArray(detail.citations) ? { citations: scrubSecrets(detail.citations, [accessToken], { nested: true }) } : {})
          });
          notStarted.add(error);
          throw error;
        }
        try { governanceOutcome(data, response.status, accessToken); }
        catch (error) {
          if (bound && response.status === 403 && data.error.code === -32003 &&
              ['DENY', 'ESCALATE', 'HUMAN_APPROVAL'].includes(detail.outcome) &&
              detail.outcome === error.governanceOutcome) refusals.add(error);
          // An unbound HUMAN_APPROVAL cannot prove this request's own write is on hold. For a
          // mutating call, propagating it as a retryable checkpoint could replay the write;
          // treat the outcome as unknown and require reconciliation instead. Reads stay retryable.
          if (!bound && error.governanceOutcome === 'HUMAN_APPROVAL' && (toolName === 'propose' || toolName === 'apply_proposal')) {
            delete error.governanceOutcome; delete error.approvalId; delete error.decisionId; delete error.evidenceId; delete error.expiresAt;
            error.writeOutcomeUnknown = true;
          }
          throw error;
        }
        if (!response.ok) throw new Error('MCP request failed');
        // Alone, Kognos says why it refused, so that the agent can correct its call.
        if (this.direct && data?.result?.isError === true) { const reason = data.result.content?.[0]?.text; if (typeof reason === 'string') throw Object.assign(new Error(scrubSecrets(reason, [accessToken], { nested: true }).slice(0, 300)), { refusal: true }); }
        if (data?.jsonrpc !== '2.0' || data.id !== id || data.error || !Object.hasOwn(data, 'result') || data.result?.isError) throw new Error('MCP request failed');
        const result = scrubSecrets(data.result, [accessToken], { nested: true }); return { result, sourceCitations: citations(result) };
      })()]);
    } catch (error) { if (this.direct ? error.refusal : (error.governanceOutcome || error.writeOutcomeUnknown)) throw error; throw new Error('Kognos MCP request failed'); } finally { this.activeSessions.delete(JSON.stringify([context.runId, context.agentId, context.principalId ?? null])); clearTimeout(timer); controller.abort(); }
  }
}
export function registerKognosTools(dispatcher, options) {
  const client = new KognosClient({ ...options, dispatcher });
  client.register();
  const previous = dispatcher.releaseRun?.bind(dispatcher);
  dispatcher.releaseRun = runId => { previous?.(runId); client.releaseRun(runId); };
  return client.tools.map(name => ({ type: 'function', function: { name, description: `${client.direct ? '' : 'Governed '}Firm Brain ${name}`, parameters: { type: 'object', properties: schemas[name][0], required: schemas[name][1], additionalProperties: false } } }));
}
