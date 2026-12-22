import { realpath, stat, lstat, readFile, open, readdir } from 'node:fs/promises';
import { resolve, relative, isAbsolute, dirname, basename, sep } from 'node:path';
import { constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { createEnvironmentProfile, validateEgressUrl } from './sandbox.js';
import { resolveSecret, scrubSecrets } from './secrets.js';

function inside(root, path) { const r = relative(root, path); return r === '' || (!r.startsWith(`..${sep}`) && r !== '..' && !isAbsolute(r)); }
async function safePath(rootPath, path, missing = false) {
  if (typeof path !== 'string' || !path || isAbsolute(path)) throw new Error('Invalid workspace path');
  const root = await realpath(rootPath), target = resolve(root, path);
  if (!inside(root, target)) throw new Error('Workspace path denied');
  let cursor = root; for (const part of relative(root, target).split(sep).filter(Boolean)) { cursor = resolve(cursor, part); try { if ((await lstat(cursor)).isSymbolicLink()) throw new Error('Workspace symlink denied'); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  let resolved; try { resolved = await realpath(target); } catch (error) { if (!missing || error.code !== 'ENOENT') throw error; resolved = resolve(await realpath(dirname(target)), basename(target)); }
  if (!inside(root, resolved)) throw new Error('Workspace path denied');
  return resolved;
}
function textArg(value, name) { if (typeof value !== 'string') throw new TypeError(`Invalid ${name}`); return value; }
function definitions() {
  const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
  const str = { type: 'string' };
  const defs = { file_read: { description: 'Read a workspace file', parameters: object({ path: str }, ['path']) }, file_write: { description: 'Write a workspace file', parameters: object({ path: str, content: str }, ['path', 'content']) }, file_list: { description: 'List a workspace directory', parameters: object({ path: str }) }, shell_execute: { description: 'Run an allowed command', parameters: object({ command: str, args: { type: 'array', items: str }, cwd: str, secrets: { type: 'object', additionalProperties: str } }, ['command', 'args']) }, browser_fetch: { description: 'Fetch an allowed URL', parameters: object({ url: str, headers: { type: 'object', additionalProperties: str }, secretHeaders: { type: 'object', additionalProperties: str } }, ['url']) } };
  return Object.entries(defs).map(([name, definition]) => ({ type: 'function', function: { name, ...definition } }));
}
export function registerGovernedTools(dispatcher, options) {
  if (!dispatcher || typeof dispatcher.register !== 'function' || !options) throw new TypeError('Dispatcher and options required');
  const p = createEnvironmentProfile(options.profile), resolver = options.secretResolver, fetcher = options.fetch ?? globalThis.fetch;
  const handlers = {
    async file_read(a) { const path = await safePath(p.workspaceRoot, a.path); const s = await stat(path); if (!s.isFile() || s.size > p.maxFileBytes) throw new Error('File exceeds limit or is not a file'); const b = await readFile(path); if (b.length > p.maxFileBytes) throw new Error('File exceeds limit'); return b.toString('utf8'); },
    async file_write(a) { if (p.readOnly) throw new Error('Workspace is read only'); const content = textArg(a.content, 'content'); if (Buffer.byteLength(content) > p.maxFileBytes) throw new Error('File exceeds limit'); const file = await open(await safePath(p.workspaceRoot, a.path, true), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o666); try { await file.writeFile(content); } finally { await file.close(); } return { written: Buffer.byteLength(content) }; },
    async file_list(a) { const entries = await readdir(await safePath(p.workspaceRoot, a.path ?? '.')); if (Buffer.byteLength(JSON.stringify(entries)) > p.maxOutputBytes) throw new Error('Output exceeds limit'); return entries; },
    async shell_execute(a, context) {
      const controller = new AbortController(); let timer;
      const timed = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('Command timed out')); }, p.timeoutMs); });
      try { return await Promise.race([shell(), timed]); } finally { clearTimeout(timer); controller.abort(); }
      async function shell() {
      if (!p.unsafeUnisolatedShell) throw new Error('Shell isolation required');
      const command = textArg(a.command, 'command'); if (!/^[A-Za-z0-9_.+-]+$/.test(command) || !p.allowedCommands.includes(command)) throw new Error('Command denied');
      if (!Array.isArray(a.args) || !a.args.every(x => typeof x === 'string')) throw new TypeError('Invalid command arguments');
      const cwd = await safePath(p.workspaceRoot, a.cwd ?? '.'); const env = {}; for (const key of p.allowedEnv) if (Object.hasOwn(process.env, key)) env[key] = process.env[key];
      const values = []; try { for (const [key, ref] of Object.entries(a.secrets ?? {})) { if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || !p.allowedSecretEnv.includes(key) || /^(NODE_.*|LD_.*|DYLD_.*|PATH|PYTHON.*|RUBY.*|PERL.*|BASH_ENV|ENV|IFS|SHELL|HOME|TMPDIR|GCONV_PATH|LOCPATH|NLSPATH|CDPATH|GIT_.*|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|CLASSPATH)$/i.test(key)) throw new Error('Invalid environment name'); const value = await resolveSecret(ref, resolver, { ...context, toolName: 'shell_execute', destination: command }); values.push(value); env[key] = value; }
        if (controller.signal.aborted) throw new Error('Command timed out');
        return await new Promise((resolvePromise, reject) => { let child; try { child = spawn(command, a.args, { cwd, env, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch { return reject(new Error('Command failed')); } controller.signal.addEventListener('abort', () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, { once: true }); let size = 0, stdout = [], stderr = [], done = false; const finish = (err, result) => { if (done) return; done = true; try { process.kill(-child.pid, 'SIGKILL'); } catch {}; clearTimeout(timer); if (err) reject(err); else resolvePromise(result); }; const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} finish(new Error('Command timed out')); }, p.timeoutMs); const collect = list => chunk => { size += chunk.length; if (size > p.maxOutputBytes) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} finish(new Error('Command output exceeds limit')); } else list.push(chunk); }; child.stdout.on('data', collect(stdout)); child.stderr.on('data', collect(stderr)); child.on('error', () => finish(new Error('Command failed'))); child.on('close', (code, signal) => finish(null, scrubSecrets({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), code, signal }, values))); });
      } catch (error) { throw scrubSecrets(error, values); }
      }
    },
    async browser_fetch(a, context) {
      let url = validateEgressUrl(a.url, p); const values = [], headers = {}; const controller = new AbortController(); let timer;
      const deadline = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('Request timed out')); }, p.timeoutMs); });
      try { return await Promise.race([browser(), deadline]); } finally { clearTimeout(timer); controller.abort(); }
      async function browser() { try { for (const [key, value] of Object.entries(a.headers ?? {})) { if (typeof value !== 'string' || /authorization|cookie|token|secret|key/i.test(key)) throw new Error('Sensitive headers require secret references'); if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || /[^\t\x20-\x7e\x80-\xff]/.test(value)) throw new Error('Invalid header value'); headers[key] = value; } for (const [key, ref] of Object.entries(a.secretHeaders ?? {})) { const value = await resolveSecret(ref, resolver, { ...context, toolName: 'browser_fetch', destination: url.href }); values.push(value); if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || /[^\t\x20-\x7e\x80-\xff]/.test(value)) throw new Error('Invalid header value'); headers[key] = value; }
        if (controller.signal.aborted) throw new Error('Request timed out');
        const operation = async () => { for (let hop = 0; ; hop++) { let response; try { response = await fetcher(url.href, { headers, redirect: 'manual', signal: controller.signal }); } catch { throw new Error('Request failed'); } if (response.status >= 300 && response.status < 400) { if (hop >= p.maxRedirects) throw new Error('Redirect limit exceeded'); const location = response.headers.get('location'); if (!location) throw new Error('Redirect location missing'); const next = validateEgressUrl(new URL(location, url).href, p); if (next.origin !== url.origin) throw new Error('Cross-origin redirect denied'); await response.body?.cancel(); url = next; continue; } const chunks = []; let size = 0; if (response.body) for await (const chunk of response.body) { const b = Buffer.from(chunk); size += b.length; if (size > p.maxOutputBytes) { controller.abort(); throw new Error('Response exceeds limit'); } chunks.push(b); } return scrubSecrets({ status: response.status, url: url.href, body: Buffer.concat(chunks).toString('utf8') }, values); } };
        return await operation();
      } catch (error) { throw scrubSecrets(error, values); } }
    }
  };
  for (const [name, handler] of Object.entries(handlers)) dispatcher.register(name, handler, p.profileHash, undefined, undefined, { rebind(profile) { const registrations = new Map(); registerGovernedTools({ register(toolName, toolHandler, profileHash, validate, normalize, binding) { registrations.set(toolName, { handler: toolHandler, profileHash, validate, normalize, ...binding }); } }, { ...options, profile }); return registrations.get(name); } });
  return definitions();
}
