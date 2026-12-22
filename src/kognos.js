import { randomUUID, createHash } from 'node:crypto';
import { GovernedToolDispatcher } from './dispatcher.js';
import { createEnvironmentProfile, validateEgressUrl } from './sandbox.js';
import { contextHeaders } from './common.js';
import { scrubSecrets } from './secrets.js';

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const FIRM_BRAIN_TOOLS = Object.freeze(['whoami', 'get_truth_map', 'get_context_pack', 'get_playbook', 'resolve_source', 'get_passage', 'list_signals_since', 'propose', 'health']);
const schemas = {
  whoami: [{}, []], get_truth_map: [{}, []], health: [{}, []],
  get_context_pack: [{ purpose: { type: 'string' }, entity: { type: ['string', 'null'] }, query: { type: ['string', 'null'] }, query_vector: { type: ['array', 'null'], items: { type: 'number' } }, limit: { type: 'integer' }, as_of_valid: { type: ['string', 'null'] }, as_of_recorded: { type: ['string', 'null'] }, rrf_k: { type: 'number' }, text_weight: { type: 'number' }, vector_weight: { type: 'number' } }, []],
  get_playbook: [{ key: { type: 'string' } }, ['key']], resolve_source: [{ question_class: { type: 'string' } }, ['question_class']],
  get_passage: [{ ref: { type: 'string' }, mode: { type: 'string', enum: ['read', 'grep'] }, query: { type: ['string', 'null'] }, as_of_valid: { type: ['string', 'null'] }, as_of_recorded: { type: ['string', 'null'] } }, ['ref']],
  list_signals_since: [{ cursor: { type: ['string', 'null'] }, limit: { type: 'integer' } }, []],
  propose: [{ kind: { type: 'string', enum: ['working', 'relationship', 'institutional', 'verified_fact'] }, payload: { type: 'object' } }, ['kind', 'payload']]
};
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
  if (name === 'propose') validateProposal(args, limit);
}
function citations(result) {
  const values = [result?.structuredContent, result];
  for (const item of result?.content ?? []) if (item?.type === 'text' && typeof item.text === 'string') { try { values.push(JSON.parse(item.text)); } catch {} }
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
function collectEnvelope(envelope, found, fallback) {
  if (envelope === undefined) return;
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) { found.push({ source: fallback, outcome: 'DENY' }); return; }
  if (envelope.outcomes !== undefined) {
    if (!Array.isArray(envelope.outcomes) || envelope.outcomes.length === 0) found.push({ source: envelope, outcome: 'DENY' });
    else for (const item of envelope.outcomes) found.push({ source: envelope, outcome: knownOutcome(item) ?? 'DENY' });
  }
  if (envelope.outcome !== undefined) found.push({ source: envelope, outcome: knownOutcome(envelope.outcome) ?? 'DENY' });
  else if (knownOutcome(envelope.decision)) found.push({ source: envelope, outcome: knownOutcome(envelope.decision) });
  else if (knownOutcome(envelope.status)) found.push({ source: envelope, outcome: knownOutcome(envelope.status) });
  else if (envelope.outcomes === undefined && envelope.decision === undefined && envelope.status === undefined) found.push({ source: envelope, outcome: 'DENY' });
  else if (envelope.decision !== undefined || envelope.status !== undefined) found.push({ source: envelope, outcome: 'DENY' });
}
function collectLegacy(source, found) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return;
  if (source.outcomes !== undefined) {
    if (!Array.isArray(source.outcomes) || source.outcomes.length === 0) found.push({ source, outcome: 'DENY' });
    else for (const item of source.outcomes) found.push({ source, outcome: knownOutcome(item) ?? 'DENY' });
  }
  if (typeof source.outcome === 'string') found.push({ source, outcome: knownOutcome(source.outcome) ?? 'DENY' });
  if (knownOutcome(source.decision)) found.push({ source, outcome: knownOutcome(source.decision) });
  if (typeof source.status === 'string' && (knownOutcome(source.status) || /^[A-Z][A-Z0-9_]+$/.test(source.status.trim()))) found.push({ source, outcome: knownOutcome(source.status) ?? 'DENY' });
}
function governanceOutcome(value, status) {
  const found = [];
  for (const envelope of [value?.governance, value?.result?.governance, value?.result?.structuredContent?.governance, value?.error?.data?.governance, value?._meta?.governance, value?.result?._meta?.governance]) collectEnvelope(envelope, found, value);
  const legacy = [value, value?.result, value?.result?.structuredContent, value?.error?.data, value?.data];
  for (const item of value?.result?.content ?? []) if (item?.type === 'text' && typeof item.text === 'string') { try { const parsed = JSON.parse(item.text); if (parsed?.governance !== undefined) collectEnvelope(parsed.governance, found, parsed); legacy.push(parsed, parsed?.data, parsed?.error?.data); } catch {} }
  for (const source of legacy) collectLegacy(source, found);
  const httpOutcome = ({ 403: 'DENY', 409: 'ESCALATE', 202: 'HUMAN_APPROVAL' })[status];
  if (httpOutcome) found.push({ source: value, outcome: httpOutcome });
  found.sort((a, b) => GOVERNANCE_ORDER.indexOf(a.outcome) - GOVERNANCE_ORDER.indexOf(b.outcome));
  const selected = found[0];
  if (selected && selected.outcome !== 'ALLOW') {
    const error = new Error(`Tool ${selected.outcome.toLowerCase()}`); error.governanceOutcome = selected.outcome;
    for (const key of ['approvalId', 'decisionId', 'evidenceId', 'expiresAt']) error[key] = selected.source?.[key] ?? value?.[key] ?? value?.result?.[key] ?? value?.error?.data?.[key] ?? value?.result?.structuredContent?.[key];
    throw error;
  }
}
export class KognosClient {
  constructor({ dispatcher, proxyUrl, profile, trustedProxyOrigins = [], fetch: fetcher = globalThis.fetch }) {
    if (!(dispatcher instanceof GovernedToolDispatcher) || typeof fetcher !== 'function') throw new TypeError('Dispatcher and fetch required');
    this.dispatcher = dispatcher; this.profile = createEnvironmentProfile(profile); const url = validateEgressUrl(proxyUrl, this.profile); if (url.search || url.hash || ![new URL(dispatcher.url).origin, ...trustedProxyOrigins.map(origin => new URL(origin).origin)].includes(url.origin)) throw new Error('Untrusted proxy URL'); this.proxyUrl = url.href; this.profileHash = createHash('sha256').update(JSON.stringify([this.profile.profileHash, url.origin + url.pathname])).digest('hex'); this.fetch = fetcher; this.sessions = new Map();
  }
  async call(toolName, args, context, approval) {
    if (!FIRM_BRAIN_TOOLS.includes(toolName)) throw new Error('Tool is not allowed');
    if (!context?.agentId || !context?.runId || (typeof context?.workloadToken !== 'string' || !context.workloadToken.trim()) || typeof context.purpose !== 'string' || !context.purpose.trim()) throw new Error('Run identity, workload credential and purpose are required');
    return this.dispatcher.dispatch({ toolName, args, context, approval });
  }
  register() {
    for (const name of FIRM_BRAIN_TOOLS) if (this.dispatcher.handlers.has(name)) throw new Error('Duplicate tool registration');
    for (const name of FIRM_BRAIN_TOOLS) this.dispatcher.register(name, (args, context) => this.#invoke(name, args, context), this.profileHash, (args, context) => {
      if (!context?.agentId || !context?.runId || (typeof context?.workloadToken !== 'string' || !context.workloadToken.trim()) || typeof context.purpose !== 'string' || !context.purpose.trim()) throw new Error('Run identity, workload credential and purpose are required');
      validateArgs(name, args, context, this.profile.maxFileBytes);
    }, (args, context) => name === 'get_context_pack' && args.purpose === undefined ? { ...args, purpose: context.purpose } : args, { bindingType: 'remote' });
  }
  proposeMemory(kind, payload, context, approval) { return this.call('propose', { kind, payload }, context, approval); }
  releaseRun(runId) { for (const key of [...this.sessions.keys()]) if (JSON.parse(key)[0] === runId) this.sessions.delete(key); }
  async #invoke(toolName, args, context) {
    if (!context?.agentId || !context?.runId || (typeof context?.workloadToken !== 'string' || !context.workloadToken.trim()) || typeof context.purpose !== 'string' || !context.purpose.trim()) throw new Error('Run identity, workload credential and purpose are required');
    validateArgs(toolName, args, context, this.profile.maxFileBytes);
    const url = validateEgressUrl(this.proxyUrl, this.profile); const controller = new AbortController(); let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('MCP request timed out')); }, this.profile.timeoutMs); });
    try {
      return await Promise.race([timeout, (async () => {
        const id = randomUUID(); const meta = Object.fromEntries(['runId', 'sessionId', 'agentId', 'subject', 'purpose', 'location', 'principalId', 'lineage', 'rootRunId', 'scopes', 'entitlements', 'permissions'].filter(k => context[k] !== undefined).map(k => [k, context[k]])); if (context.lineage?.rootRunId) meta.rootRunId = context.lineage.rootRunId; for (const key of ['decisionId', 'evidenceId', 'argumentsHash', 'approvalId', 'idempotencyKey']) if (context.governance?.[key] !== undefined) meta[key] = context.governance[key]; const callArgs = args; const sessionKey = JSON.stringify([context.runId, context.agentId, context.principalId ?? null]); const sessionId = this.sessions.get(sessionKey); const response = await this.fetch(url.href, { method: 'POST', redirect: 'error', signal: controller.signal, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': MCP_PROTOCOL_VERSION, ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}), ...contextHeaders({ ...context, workloadToken: undefined }), Authorization: `Bearer ${context.workloadToken}`, 'X-Kognita-Purpose': context.purpose }, body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: toolName, arguments: callArgs, _meta: meta } }) });
        if (response.status === 404) this.sessions.delete(sessionKey); else { const session = response.headers.get('mcp-session-id'); if (session) { this.sessions.set(sessionKey, session); if (this.sessions.size > 64) this.sessions.delete(this.sessions.keys().next().value); } }
        let size = 0; const chunks = []; if (response.body) for await (const chunk of response.body) { size += chunk.length; if (size > this.profile.maxOutputBytes) throw new Error('MCP response exceeds limit'); chunks.push(Buffer.from(chunk)); }
        let data; const raw = Buffer.concat(chunks).toString('utf8'); try { if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) { const messages = raw.split(/\r?\n\r?\n/).map(event => event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')).filter(Boolean).map(JSON.parse); data = messages.find(message => message.id === id); } else data = JSON.parse(raw); } catch { governanceOutcome(undefined, response.status); throw new Error('Invalid MCP response'); } governanceOutcome(data, response.status); if (!response.ok) throw new Error('MCP request failed');
        if (data?.jsonrpc !== '2.0' || data.id !== id || data.error || !Object.hasOwn(data, 'result') || data.result?.isError) throw new Error('MCP request failed');
        const result = scrubSecrets(data.result, [context.workloadToken]); return { result, sourceCitations: citations(result) };
      })()]);
    } catch (error) { if (error.governanceOutcome) throw error; throw new Error('Kognos MCP request failed'); } finally { clearTimeout(timer); controller.abort(); }
  }
}
export function registerKognosTools(dispatcher, options) {
  const client = new KognosClient({ ...options, dispatcher });
  client.register();
  return FIRM_BRAIN_TOOLS.map(name => ({ type: 'function', function: { name, description: `Governed Firm Brain ${name}`, parameters: { type: 'object', properties: schemas[name][0], required: schemas[name][1], additionalProperties: false } } }));
}
