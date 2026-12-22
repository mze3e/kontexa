import { realpath, stat, readFile, writeFile, readdir } from 'node:fs/promises';
import { resolve, relative, isAbsolute, dirname, basename, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { createEnvironmentProfile, validateEgressUrl } from './sandbox.js';
import { resolveSecret, scrubSecrets } from './secrets.js';

function inside(root, path) { const r = relative(root, path); return r === '' || (!r.startsWith(`..${sep}`) && r !== '..' && !isAbsolute(r)); }
async function safePath(rootPath, path, missing = false) {
  if (typeof path !== 'string' || !path || isAbsolute(path)) throw new Error('Invalid workspace path');
  const root = await realpath(rootPath), target = resolve(root, path);
  if (!inside(root, target)) throw new Error('Workspace path denied');
  let resolved; try { resolved = await realpath(target); } catch (error) { if (!missing || error.code !== 'ENOENT') throw error; resolved = resolve(await realpath(dirname(target)), basename(target)); }
  if (!inside(root, resolved)) throw new Error('Workspace path denied');
  return resolved;
}
function textArg(value, name) { if (typeof value !== 'string') throw new TypeError(`Invalid ${name}`); return value; }
function definitions() {
  const object = properties => ({ type: 'object', properties, additionalProperties: false });
  const str = { type: 'string' };
  return { file_read: { description: 'Read a workspace file', parameters: object({ path: str }) }, file_write: { description: 'Write a workspace file', parameters: object({ path: str, content: str }) }, file_list: { description: 'List a workspace directory', parameters: object({ path: str }) }, shell_execute: { description: 'Run an allowed command', parameters: object({ command: str, args: { type: 'array', items: str }, cwd: str, secrets: { type: 'object', additionalProperties: str } }) }, browser_fetch: { description: 'Fetch an allowed URL', parameters: object({ url: str, headers: { type: 'object', additionalProperties: str }, secretHeaders: { type: 'object', additionalProperties: str } }) } };
}
export function registerGovernedTools(dispatcher, options) {
  if (!dispatcher || typeof dispatcher.register !== 'function' || !options) throw new TypeError('Dispatcher and options required');
  const p = createEnvironmentProfile(options.profile), resolver = options.secretResolver, fetcher = options.fetch ?? globalThis.fetch;
  const handlers = {
    async file_read(a) { const path = await safePath(p.workspaceRoot, a.path); const s = await stat(path); if (!s.isFile() || s.size > p.maxFileBytes) throw new Error('File exceeds limit or is not a file'); const b = await readFile(path); if (b.length > p.maxFileBytes) throw new Error('File exceeds limit'); return b.toString('utf8'); },
    async file_write(a) { if (p.readOnly) throw new Error('Workspace is read only'); const content = textArg(a.content, 'content'); if (Buffer.byteLength(content) > p.maxFileBytes) throw new Error('File exceeds limit'); await writeFile(await safePath(p.workspaceRoot, a.path, true), content, { flag: 'w' }); return { written: Buffer.byteLength(content) }; },
    async file_list(a) { const entries = await readdir(await safePath(p.workspaceRoot, a.path ?? '.')); if (Buffer.byteLength(JSON.stringify(entries)) > p.maxOutputBytes) throw new Error('Output exceeds limit'); return entries; },
    async shell_execute(a, context) {
      const command = textArg(a.command, 'command'); if (!/^[A-Za-z0-9_.+-]+$/.test(command) || !p.allowedCommands.includes(command)) throw new Error('Command denied');
      if (!Array.isArray(a.args) || !a.args.every(x => typeof x === 'string')) throw new TypeError('Invalid command arguments');
      const cwd = await safePath(p.workspaceRoot, a.cwd ?? '.'); const env = {}; for (const key of p.allowedEnv) if (Object.hasOwn(process.env, key)) env[key] = process.env[key];
      const values = []; try { for (const [key, ref] of Object.entries(a.secrets ?? {})) { if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Invalid environment name'); const value = await resolveSecret(ref, resolver, context); values.push(value); env[key] = value; }
        return await new Promise((resolvePromise, reject) => { let child; try { child = spawn(command, a.args, { cwd, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] }); } catch { return reject(new Error('Command failed')); } let size = 0, stdout = [], stderr = [], done = false; const finish = (err, result) => { if (done) return; done = true; clearTimeout(timer); if (err) reject(err); else resolvePromise(result); }; const timer = setTimeout(() => { child.kill('SIGKILL'); finish(new Error('Command timed out')); }, p.timeoutMs); const collect = list => chunk => { size += chunk.length; if (size > p.maxOutputBytes) { child.kill('SIGKILL'); finish(new Error('Command output exceeds limit')); } else list.push(chunk); }; child.stdout.on('data', collect(stdout)); child.stderr.on('data', collect(stderr)); child.on('error', () => finish(new Error('Command failed'))); child.on('close', (code, signal) => finish(null, scrubSecrets({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), code, signal }, values))); });
      } catch (error) { throw scrubSecrets(error, values); }
    },
    async browser_fetch(a, context) {
      let url = validateEgressUrl(a.url, p); const values = [], headers = {}; const controller = new AbortController(); let timer;
      try { for (const [key, value] of Object.entries(a.headers ?? {})) { if (typeof value !== 'string' || /authorization|cookie|token|secret|key/i.test(key)) throw new Error('Sensitive headers require secret references'); headers[key] = value; } for (const [key, ref] of Object.entries(a.secretHeaders ?? {})) { const value = await resolveSecret(ref, resolver, context); values.push(value); headers[key] = value; }
        const operation = async () => { for (let hop = 0; ; hop++) { const response = await fetcher(url.href, { headers, redirect: 'manual', signal: controller.signal }); if (response.status >= 300 && response.status < 400) { if (hop >= p.maxRedirects) throw new Error('Redirect limit exceeded'); const location = response.headers.get('location'); if (!location) throw new Error('Redirect location missing'); const next = validateEgressUrl(new URL(location, url).href, p); if (next.origin !== url.origin) throw new Error('Cross-origin redirect denied'); await response.body?.cancel(); url = next; continue; } const chunks = []; let size = 0; if (response.body) for await (const chunk of response.body) { const b = Buffer.from(chunk); size += b.length; if (size > p.maxOutputBytes) { controller.abort(); throw new Error('Response exceeds limit'); } chunks.push(b); } return scrubSecrets({ status: response.status, url: url.href, body: Buffer.concat(chunks).toString('utf8') }, values); } };
        return await Promise.race([operation(), new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('Request timed out')); }, p.timeoutMs); })]);
      } catch (error) { throw scrubSecrets(error, values); } finally { clearTimeout(timer); }
    }
  };
  for (const [name, handler] of Object.entries(handlers)) dispatcher.register(name, handler);
  return definitions();
}
