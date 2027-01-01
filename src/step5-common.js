import { bearer, request, references, contextHeaders, rejectCredentials, redactBearer } from './common.js';
import { argumentsHash, KognitaMcpDispatcher } from './dispatcher.js';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { FileCheckpointStore, InMemoryCheckpointStore } from './checkpoints.js';
import { statedOutcomes, strongestOutcome, outcomeToBoundary } from './evolve.js';

export function freeze(value) { if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }
export function required(value, name) { if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)) throw new TypeError(`Invalid ${name}`); return value; }
export function strings(value, name) { if (!Array.isArray(value) || value.some(x => typeof x !== 'string' || !x.trim()) || new Set(value).size !== value.length) throw new TypeError(`Invalid ${name}`); return value; }
export function subset(child, parent, name) { strings(child, name); strings(parent, `parent ${name}`); if (child.some(x => !parent.includes(x))) throw new Error(`${name} exceeds parent authority`); }
export function token(context) { required(context?.workloadToken, 'workload token'); if (context.tokenExpiresAt !== undefined && (!Number.isFinite(Date.parse(context.tokenExpiresAt)) || Date.parse(context.tokenExpiresAt) <= Date.now())) throw new Error('Workload token expired'); }
// Alone, there is no workload identity to present. Each run still gets its own value, so that a parent and a child
// stay distinct. It is never sent anywhere.
export function localToken(mode, value) { return value === undefined && mode === 'local' ? `local-${randomUUID()}` : value; }
export function sameMode(runtime, dispatcher) {
  // Both ask for a separate decision, which the proxy does not serve. Refuse before a token or message is sent.
  if ([dispatcher, runtime.dispatcher].some(item => item instanceof KognitaMcpDispatcher))
    throw new TypeError('Routines and delegation cannot run through the Kognita proxy yet');
  if ((dispatcher.mode ?? 'kognita') !== runtime.mode || (runtime.mode === 'local' && dispatcher.approvals !== runtime.dispatcher.approvals)) throw new TypeError('The runner and its runtime must use the same connection mode');
}
// Alone, approvals come only from the runtime's own record. With Kognita, only from Kognita.
export function checkApprovals(mode, own, adapter) { if (mode === 'local' ? !own || adapter !== own : adapter?.mode === 'local') throw new TypeError('The approvals do not match the connection mode'); return adapter; }
export function checkStores(mode, runs, approvals) {
  if (mode !== 'local' || !runs) return;
  const own = approvals?.store;
  if (runs === own || (runs.path && own.path && resolve(runs.path) === resolve(own.path))) throw new TypeError('Local approvals need their own store');
  if (runs instanceof FileCheckpointStore && own instanceof InMemoryCheckpointStore) throw new TypeError('Runs kept in a file need approvals kept in a file');
}
// Alone, a runner or an inbox keeps the approvals it was created with.
export function keepApprovals(target, mode) { if (mode === 'local') Object.defineProperty(target, 'approvalAdapter', { writable: false, configurable: false }); }
export async function decide(dispatcher, action, args, context) {
  token(context); rejectCredentials(args);
  const check = value => { if (!value || typeof value !== 'object') return; for (const [key, item] of Object.entries(value)) { if (/token|secret|password|credential|authorization|api.?key/i.test(key) || (typeof item === 'string' && item.includes(context.workloadToken))) throw new TypeError('Credential in decision arguments'); check(item); } }; check(args);
  const { workloadToken, tokenExpiresAt, ...publicContext } = context;
  rejectCredentials(publicContext);
  if (dispatcher.mode === 'local') return decisionOf(await dispatcher.decision({ toolName: action, args, hash: argumentsHash(args), context: publicContext }));
  const response = await request(`${dispatcher.url}/v1/decide`, { method: 'POST', headers: { 'content-type': 'application/json', ...contextHeaders({ ...publicContext, workloadToken: undefined }), Authorization: bearer(workloadToken) }, body: JSON.stringify({ ...publicContext, toolName: action, arguments: args, argumentsHash: argumentsHash(args) }) }, dispatcher.timeoutMs);
  if (!response.ok) throw new Error('Kognita decision failed');
  return decisionOf(await response.json());
}
function decisionOf(data) {
  const refs = references(data); const outcome = strongestOutcome([data.outcome, ...statedOutcomes(data)]);
  const approvalId = data.approvalId ?? data.approval?.approvalId;
  const normalizedApprovalId = typeof approvalId === 'number' && Number.isSafeInteger(approvalId) && approvalId >= 0 ? String(approvalId) : approvalId;
  return { ...refs, outcome, evolveBoundary: outcomeToBoundary(outcome), ...(typeof normalizedApprovalId === 'string' && normalizedApprovalId.trim() ? { approvalId: normalizedApprovalId } : {}), ...(data.expiresAt ?? data.approval?.expiresAt ? { expiresAt: data.expiresAt ?? data.approval?.expiresAt } : {}) };
}
export function scrub(value, credential) { if (typeof value === 'string') return redactBearer(value.split(credential || '\0').join('[redacted]')); if (Array.isArray(value)) return value.map(x => scrub(x, credential)); if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, /token|secret|password|credential|authorization|api.?key/i.test(k) ? '[redacted]' : scrub(v, credential)])); return value; }
