import { isIP, BlockList } from 'node:net';
import { resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
const blocked = new BlockList();
for (const [address, prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]]) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::',96],['::ffff:0:0',96],['64:ff9b::',96],['64:ff9b:1::',48],['100::',64],['2001::',23],['2001:db8::',32],['2002::',16],['fc00::',7],['fe80::',10],['fec0::',10],['ff00::',8]]) blocked.addSubnet(address, prefix, 'ipv6');

export function createEnvironmentProfile(options = {}) {
  const profile = { name: options.name ?? 'sandbox', workspaceRoot: options.workspaceRoot, readOnly: options.readOnly ?? true, allowedHosts: options.allowedHosts ?? [], allowedSchemes: options.allowedSchemes ?? ['https:'], allowPrivateNetwork: options.allowPrivateNetwork ?? false, allowedCommands: options.allowedCommands ?? [], allowedEnv: options.allowedEnv ?? [], allowedSecretEnv: options.allowedSecretEnv ?? [], unsafeUnisolatedShell: options.unsafeUnisolatedShell ?? false, timeoutMs: options.timeoutMs ?? 10000, maxOutputBytes: options.maxOutputBytes ?? 1048576, maxFileBytes: options.maxFileBytes ?? 1048576, maxRedirects: options.maxRedirects ?? 5 };
  if (typeof profile.name !== 'string' || !profile.name || typeof profile.workspaceRoot !== 'string' || !profile.workspaceRoot || typeof profile.readOnly !== 'boolean' || typeof profile.allowPrivateNetwork !== 'boolean' || !['allowedHosts', 'allowedSchemes', 'allowedCommands', 'allowedEnv', 'allowedSecretEnv'].every(k => Array.isArray(profile[k]) && profile[k].every(x => typeof x === 'string' && x.length > 0)) || !['timeoutMs', 'maxOutputBytes', 'maxFileBytes'].every(k => Number.isSafeInteger(profile[k]) && profile[k] > 0) || !Number.isSafeInteger(profile.maxRedirects) || profile.maxRedirects < 0) throw new TypeError('Invalid environment profile');
  if (profile.allowedEnv.some(k => /(_KEY|_TOKEN|_SECRET|_PASSWORD|_PASSWD|_CREDENTIAL|_AUTH|API_KEY|PRIVATE_KEY|ACCESS_KEY|SESSION_TOKEN|BEARER|COOKIE|AWS_)/i.test(k)) || typeof profile.unsafeUnisolatedShell !== 'boolean') throw new TypeError('Invalid environment profile');
  profile.workspaceRoot = realpathSync(resolve(profile.workspaceRoot));
  profile.profileHash = createHash('sha256').update(JSON.stringify(profile)).digest('hex');
  for (const k of ['allowedHosts', 'allowedSchemes', 'allowedCommands', 'allowedEnv', 'allowedSecretEnv']) profile[k] = Object.freeze([...profile[k]]);
  return Object.freeze(profile);
}
function privateAddress(host) {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(h) && blocked.check(h, isIP(h) === 4 ? 'ipv4' : 'ipv6')) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (isIP(h) === 4) { const [a, b] = h.split('.').map(Number); return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224; }
  if (isIP(h) === 6) {
    const parts = h.split(':');
    if (h === '::' || h === '::1' || /^(fc|fd|fe[89ab])/i.test(h)) return true;
    if (h.startsWith('::ffff:')) { const tail = parts.slice(-2); const n = (parseInt(tail[0], 16) * 65536 + parseInt(tail[1], 16)) >>> 0; return privateAddress([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')); }
    return false;
  }
  return false;
}
export function validateEgressUrl(value, profile) {
  let url; try { url = new URL(value); } catch { throw new Error('Invalid egress URL'); }
  if (!profile || !Array.isArray(profile.allowedHosts) || !profile.allowedHosts.length || !Array.isArray(profile.allowedSchemes) || !profile.allowedSchemes.includes(url.protocol) || url.username || url.password) throw new Error('Egress denied');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!profile.allowPrivateNetwork && privateAddress(host)) throw new Error('Egress denied');
  const port = url.port || ({ 'https:': '443', 'http:': '80' })[url.protocol] || '';
  const allowed = profile.allowedHosts.some(entry => {
    try { const rule = new URL(`${url.protocol}//${entry.replace(/^\*\./, '')}`); if (rule.pathname !== '/' || rule.search || rule.hash || rule.username || rule.password) return false; const domain = rule.hostname.toLowerCase().replace(/\.$/, ''); const rulePort = rule.port || ({ 'https:': '443', 'http:': '80' })[url.protocol] || ''; return port === rulePort && (entry.startsWith('*.') ? host.endsWith(`.${domain}`) : host === domain); } catch { return false; }
  });
  if (!allowed) throw new Error('Egress denied');
  return url;
}
