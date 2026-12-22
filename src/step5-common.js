import { request, references, contextHeaders, rejectCredentials } from './common.js';
import { argumentsHash } from './dispatcher.js';
import { normalizeOutcome, strongestOutcome, outcomeToBoundary } from './evolve.js';

export function freeze(value) { if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }
export function required(value, name) { if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)) throw new TypeError(`Invalid ${name}`); return value; }
export function strings(value, name) { if (!Array.isArray(value) || value.some(x => typeof x !== 'string' || !x.trim()) || new Set(value).size !== value.length) throw new TypeError(`Invalid ${name}`); return value; }
export function subset(child, parent, name) { strings(child, name); strings(parent, `parent ${name}`); if (child.some(x => !parent.includes(x))) throw new Error(`${name} exceeds parent authority`); }
export function token(context) { required(context?.workloadToken, 'workload token'); if (context.tokenExpiresAt !== undefined && (!Number.isFinite(Date.parse(context.tokenExpiresAt)) || Date.parse(context.tokenExpiresAt) <= Date.now())) throw new Error('Workload token expired'); }
export async function decide(dispatcher, action, args, context) {
  token(context); rejectCredentials(args);
  const check = value => { if (!value || typeof value !== 'object') return; for (const [key, item] of Object.entries(value)) { if (/token|secret|password|credential|authorization|api.?key/i.test(key) || (typeof item === 'string' && item.includes(context.workloadToken))) throw new TypeError('Credential in decision arguments'); check(item); } }; check(args);
  const { workloadToken, tokenExpiresAt, ...publicContext } = context;
  rejectCredentials(publicContext);
  const response = await request(`${dispatcher.url}/v1/decide`, { method: 'POST', headers: { 'content-type': 'application/json', ...contextHeaders({ ...publicContext, workloadToken: undefined }), Authorization: `Bearer ${workloadToken}` }, body: JSON.stringify({ ...publicContext, toolName: action, arguments: args, argumentsHash: argumentsHash(args) }) }, dispatcher.timeoutMs);
  if (!response.ok) throw new Error('Kognita decision failed');
  const data = await response.json(); const refs = references(data);
  const outcome = data.outcomes === undefined ? normalizeOutcome(data.outcome) : strongestOutcome([data.outcome, ...data.outcomes]);
  const approvalId = data.approvalId ?? data.approval?.approvalId;
  const normalizedApprovalId = typeof approvalId === 'number' && Number.isSafeInteger(approvalId) && approvalId >= 0 ? String(approvalId) : approvalId;
  return { ...refs, outcome, evolveBoundary: outcomeToBoundary(outcome), ...(typeof normalizedApprovalId === 'string' && normalizedApprovalId.trim() ? { approvalId: normalizedApprovalId } : {}), ...(data.expiresAt ?? data.approval?.expiresAt ? { expiresAt: data.expiresAt ?? data.approval?.expiresAt } : {}) };
}
export function scrub(value, credential) { if (typeof value === 'string') return value.split(credential || '\0').join('[redacted]').replace(/\bBearer\s+([A-Za-z0-9._~+\/-]{8,})={0,2}/gi, (match, token) => /^(responsibilities|bonds)$/i.test(token) || (token.length < 12 && !/\d/.test(token)) ? match : 'Bearer [redacted]'); if (Array.isArray(value)) return value.map(x => scrub(x, credential)); if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, /token|secret|password|credential|authorization|api.?key/i.test(k) ? '[redacted]' : scrub(v, credential)])); return value; }
