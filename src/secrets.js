export function isSecretRef(value) { return typeof value === 'string' && /^secret:\/\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value); }
export async function resolveSecret(ref, resolver, context) {
  if (!isSecretRef(ref)) throw new TypeError('A secret reference is required');
  if (typeof context?.workloadToken !== 'string' || !context.workloadToken.trim()) throw new Error('Workload credential required');
  if (!resolver || typeof resolver.resolve !== 'function') throw new Error('Secret resolver required');
  let value; try { value = await resolver.resolve(ref, context); } catch { throw new Error('Secret resolution failed'); }
  if (typeof value !== 'string' || !value) throw new Error('Unknown secret reference');
  return value;
}
// With nested, JSON held inside a string is decoded too, because a secret can be spelled there with escapes.
export function scrubSecrets(value, secrets, { nested = false } = {}) {
  const patterns = [...new Set(secrets.filter(s => typeof s === 'string' && s.length).flatMap(s => [s, s.trim()].flatMap(v => [v, JSON.stringify(v).slice(1, -1), Buffer.from(v).toString('base64'), Buffer.from(v).toString('base64').replace(/=+$/, ''), Buffer.from(v).toString('base64url'), Buffer.from(v).toString('hex'), Buffer.from(v).toString('hex').toUpperCase(), encodeURIComponent(v)]).concat(s.split(/\r?\n/).filter(line => line.trim().length >= 4)).filter(Boolean)))].sort((a, b) => b.length - a.length);
  const clean = s => patterns.reduce((text, pattern) => text.split(pattern).join('[REDACTED]'), s);
  const text = input => {
    if (nested && /^\s*["[{]/.test(input)) {
      let data; try { data = JSON.parse(input); } catch { return clean(input); }
      const before = JSON.stringify(data); const after = JSON.stringify(visit(data));
      if (after !== before) return clean(after);
    }
    return clean(input);
  };
  const seen = new WeakMap();
  function visit(input) { if (typeof input === 'string') return text(input); if (input instanceof Error) return new Error(clean(input.message)); if (!input || typeof input !== 'object') return input; if (seen.has(input)) return seen.get(input); const out = Array.isArray(input) ? [] : {}; seen.set(input, out); for (const [key, val] of Object.entries(input)) Object.defineProperty(out, clean(key), { value: visit(val), enumerable: true, configurable: true, writable: true }); return out; }
  return visit(value);
}
