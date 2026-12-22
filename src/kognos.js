import { randomUUID } from 'node:crypto';
import { GovernedToolDispatcher } from './dispatcher.js';
import { createEnvironmentProfile, validateEgressUrl } from './sandbox.js';
import { contextHeaders } from './common.js';
import { scrubSecrets } from './secrets.js';

export const FIRM_BRAIN_TOOLS = Object.freeze(['whoami', 'get_truth_map', 'get_context_pack', 'get_playbook', 'resolve_source', 'get_passage', 'list_signals_since', 'propose', 'health']);
const schemas = {
  whoami: [{}, []], get_truth_map: [{}, []], health: [{}, []],
  get_context_pack: [{ purpose: { type: 'string' }, entity: { type: ['string', 'null'] }, query: { type: ['string', 'null'] }, query_vector: { type: ['array', 'null'], items: { type: 'number' } }, limit: { type: 'integer' }, as_of_valid: { type: ['string', 'null'] }, as_of_recorded: { type: ['string', 'null'] }, rrf_k: { type: 'number' }, text_weight: { type: 'number' }, vector_weight: { type: 'number' } }, ['purpose']],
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
function citations(value) {
  const found = [], seen = new Set();
  function visit(v, key = '') { if (!v || typeof v !== 'object') return; if (Array.isArray(v)) { for (const item of v) { if (/^(citations|sources|provenance|references)$/i.test(key) && (typeof item === 'string' || (item && typeof item === 'object'))) { const s = JSON.stringify(item); if (!seen.has(s)) { seen.add(s); found.push(item); } } visit(item); } return; } for (const [k, item] of Object.entries(v)) { if (/^(citation|source|provenance|reference)$/i.test(k) && (typeof item === 'string' || (item && typeof item === 'object' && !Array.isArray(item)))) { const s = JSON.stringify(item); if (!seen.has(s)) { seen.add(s); found.push(item); } } visit(item, k); } }
  visit(value); return found;
}
export class KognosClient {
  constructor({ dispatcher, proxyUrl, profile, fetch: fetcher = globalThis.fetch }) {
    if (!(dispatcher instanceof GovernedToolDispatcher) || typeof fetcher !== 'function') throw new TypeError('Dispatcher and fetch required');
    this.dispatcher = dispatcher; this.profile = createEnvironmentProfile(profile); this.proxyUrl = validateEgressUrl(proxyUrl, this.profile).href; this.fetch = fetcher;
  }
  async call(toolName, args, context, approval) {
    if (!FIRM_BRAIN_TOOLS.includes(toolName)) throw new Error('Tool is not allowed');
    if (!context?.agentId || !context?.runId || (typeof context?.workloadToken !== 'string' || !context.workloadToken.trim()) || typeof context.purpose !== 'string' || !context.purpose.trim()) throw new Error('Run identity, workload credential and purpose are required');
    if (toolName === 'propose') validateProposal(args, this.profile.maxFileBytes);
    return this.dispatcher.dispatch({ toolName, args, context, approval });
  }
  register() {
    for (const name of FIRM_BRAIN_TOOLS) if (this.dispatcher.handlers.has(name)) throw new Error('Duplicate tool registration');
    for (const name of FIRM_BRAIN_TOOLS) this.dispatcher.register(name, (args, context) => this.#invoke(name, args, context), this.profile.profileHash, (args, context) => {
      if (!context?.agentId || !context?.runId || (typeof context?.workloadToken !== 'string' || !context.workloadToken.trim()) || typeof context.purpose !== 'string' || !context.purpose.trim()) throw new Error('Run identity, workload credential and purpose are required');
      if (name === 'propose') validateProposal(args, this.profile.maxFileBytes);
    });
  }
  proposeMemory(kind, payload, context, approval) { return this.call('propose', { kind, payload }, context, approval); }
  async #invoke(toolName, args, context) {
    if (!context?.agentId || !context?.runId || (typeof context?.workloadToken !== 'string' || !context.workloadToken.trim()) || typeof context.purpose !== 'string' || !context.purpose.trim()) throw new Error('Run identity, workload credential and purpose are required');
    if (toolName === 'propose') validateProposal(args, this.profile.maxFileBytes);
    const url = validateEgressUrl(this.proxyUrl, this.profile); const controller = new AbortController(); let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('MCP request timed out')); }, this.profile.timeoutMs); });
    try {
      return await Promise.race([timeout, (async () => {
        const id = randomUUID(); const response = await this.fetch(url.href, { method: 'POST', redirect: 'error', signal: controller.signal, headers: { 'content-type': 'application/json', ...contextHeaders(context), 'X-Kognita-Purpose': context.purpose }, body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: toolName, arguments: args, _meta: context } }) });
        if (!response.ok) throw new Error('MCP request failed');
        let size = 0; const chunks = []; if (response.body) for await (const chunk of response.body) { size += chunk.length; if (size > this.profile.maxOutputBytes) throw new Error('MCP response exceeds limit'); chunks.push(Buffer.from(chunk)); }
        let data; try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('Invalid MCP response'); }
        if (data?.jsonrpc !== '2.0' || data.id !== id || data.error || !Object.hasOwn(data, 'result') || data.result?.isError) throw new Error('MCP request failed');
        const result = scrubSecrets(data.result, [context.workloadToken]); return { result, citations: citations(result) };
      })()]);
    } catch { throw new Error('Kognos MCP request failed'); } finally { clearTimeout(timer); controller.abort(); }
  }
}
export function registerKognosTools(dispatcher, options) {
  const client = new KognosClient({ ...options, dispatcher });
  client.register();
  return FIRM_BRAIN_TOOLS.map(name => ({ type: 'function', function: { name, description: `Governed Firm Brain ${name}`, parameters: { type: 'object', properties: schemas[name][0], required: schemas[name][1], additionalProperties: false } } }));
}
