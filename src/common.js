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
  if (typeof key !== 'string' || !key.trim() || /[\r\n]/.test(key)) throw new Error('The environment variable named for this key is not set');
  return key.trim();
}
export function contextHeaders(context = {}) {
  const headers = {};
  for (const [key, header] of Object.entries({ runId: 'X-Kognita-Run-Id', agentId: 'X-Kognita-Agent-Id', sessionId: 'X-Kognita-Session-Id', useCase: 'X-Kognita-Use-Case', workloadToken: 'X-Kognita-Workload-Token', purpose: 'X-Kognita-Purpose', subject: 'X-Kognita-Subject', location: 'X-Kognita-Location', principalId: 'X-Kognita-Principal-Id' })) {
    if (context[key] !== undefined) {
      if (typeof context[key] !== 'string' || !context[key] || /[\r\n]/.test(context[key])) throw new TypeError(`Invalid ${key}`);
      headers[header] = context[key];
    }
  }
  for (const key of ['lineage', 'scopes', 'entitlements', 'permissions']) if (context[key] !== undefined) headers[`X-Kognita-${key[0].toUpperCase()}${key.slice(1)}`] = JSON.stringify(context[key]);
  if (context.skill !== undefined) headers['X-Kognita-Skill'] = JSON.stringify({ name: context.skill.name, version: context.skill.version, sha256: context.skill.sha256, decisionId: context.skill.decisionId, evidenceId: context.skill.evidenceId });
  if (context.lineage?.rootRunId) headers['X-Kognita-Root-Run-Id'] = context.lineage.rootRunId;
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
