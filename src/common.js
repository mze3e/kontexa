export function rejectCredentials(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  for (const [key, item] of Object.entries(value)) {
    if (/^(?:api[_-]?key|.*api[_-]?key|authorization|password|secret|access[_-]?token)$/i.test(key)) throw new TypeError(`Standing credential is not allowed: ${key}`);
    rejectCredentials(item, seen);
  }
}
export function validateUrl(value) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('Kognita URL is required');
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Invalid Kognita URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new TypeError('Invalid Kognita URL');
  return url.href.replace(/\/$/, '');
}
// Reads a standing key by name each time it is needed, so that it is never stored in configuration.
export function keyName(name, url) {
  if (name === undefined) return undefined;
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new TypeError('A key is given as the name of an environment variable');
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(hostname)) throw new TypeError('A key is sent only over HTTPS');
  return name;
}
export function readKey(name, env) {
  if (!name) return undefined;
  const key = env[name];
  // The name is left out, in case someone gave the key itself as the name.
  if (typeof key !== 'string' || !key.trim() || !/^[\x21-\x7e]+$/.test(key.trim())) throw new Error('The environment variable named for this key is not set');
  return key.trim();
}
// A header carries Latin-1 text and drops outer spaces, so any other value could name someone else or fail after a
// decision. The value itself is never put in the message.
export function headerText(value, name) {
  if (typeof value !== 'string' || !value || value !== value.trim() || /[^\x20-\x7e\xa0-\xff]/.test(value)) throw new TypeError(`Invalid ${name}: use Latin-1 text without control characters or outer spaces`);
  return value;
}
// fetch repeats a refused header value in its error, so a credential is checked before it is used as one.
export function bearer(value) {
  if (typeof value !== 'string' || !/^[\x21-\x7e]+$/.test(value)) throw new TypeError('Invalid workload token');
  return `Bearer ${value}`;
}
// The same JSON value in ASCII.
function jsonHeader(value) { return JSON.stringify(value).replace(/[^\x20-\x7e]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`); }
export function contextHeaders(context = {}) {
  const headers = {};
  for (const [key, header] of Object.entries({ runId: 'X-Kognita-Run-Id', agentId: 'X-Kognita-Agent-Id', sessionId: 'X-Kognita-Session-Id', useCase: 'X-Kognita-Use-Case', workloadToken: 'X-Kognita-Workload-Token', purpose: 'X-Kognita-Purpose', subject: 'X-Kognita-Subject', location: 'X-Kognita-Location', principalId: 'X-Kognita-Principal-Id' })) {
    if (context[key] !== undefined) {
      if (key === 'workloadToken') bearer(context[key]);
      headers[header] = headerText(context[key], key);
    }
  }
  for (const key of ['lineage', 'scopes', 'entitlements', 'permissions']) if (context[key] !== undefined) headers[`X-Kognita-${key[0].toUpperCase()}${key.slice(1)}`] = jsonHeader(context[key]);
  if (context.skill !== undefined) headers['X-Kognita-Skill'] = jsonHeader({ name: context.skill.name, version: context.skill.version, sha256: context.skill.sha256, decisionId: context.skill.decisionId, evidenceId: context.skill.evidenceId });
  if (context.lineage?.rootRunId) headers['X-Kognita-Root-Run-Id'] = headerText(context.lineage.rootRunId, 'rootRunId');
  return headers;
}
export function references(data) {
  const refs = data?.governance ?? data;
  if (!refs || typeof refs.decisionId !== 'string' || !refs.decisionId.trim() || typeof refs.evidenceId !== 'string' || !refs.evidenceId.trim() || !Array.isArray(refs.citations) || refs.citations.length === 0 || refs.citations.some(c => typeof c !== 'string' || !c.trim())) throw new Error('Missing Kognita decision, evidence, or citations');
  return { decisionId: refs.decisionId, evidenceId: refs.evidenceId, citations: [...refs.citations] };
}
export async function request(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal, redirect: 'error' });
    const body = await response.arrayBuffer();
    return new Response([204, 205, 304].includes(response.status) ? null : body, { status: response.status, statusText: response.statusText, headers: response.headers });
  } finally { clearTimeout(timer); }
}
// Prose such as "bearer securities" is kept: one plain lower-case or capitalised word shorter than 12 letters.
// Mixed case, digits, symbols, or 12 or more characters are treated as a credential.
export function redactBearer(value) {
  return value.replace(/\bBearer\s+([A-Za-z0-9._~+\/-]{8,})={0,2}/gi, (match, token) => /^responsibilities$/i.test(token) || (token.length < 12 && /^[A-Z]?[a-z]+$/.test(token)) ? match : 'Bearer [redacted]');
}
// Direction marks and invisible characters can make a person approve something other than what will run.
export function visible(value) { return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`); }
