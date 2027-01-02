// Run this handler in an isolated tool process with no agent access to its key.
import { timingSafeEqual } from 'node:crypto';
export function createProxyToolHandler({ credential, tools }) {
  if (typeof credential !== 'string' || !/^[a-f0-9]{64}$/.test(credential)) throw new TypeError('Invalid proxy credential');
  const expected = Buffer.from('Bearer ' + credential);
  const registered = new Map(Object.entries(tools));
  return async (req, res) => {
    const reply = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const given = Buffer.from(req.headers.authorization ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return reply(403, {});
    if (req.method !== 'POST' || req.url !== '/mcp') return reply(404, {});
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 1048576) return reply(413, {});
        chunks.push(chunk);
      }
      const { id, method, jsonrpc, params } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const identity = params?._meta?.kognita;
      const handler = registered.get(params?.name);
      if (jsonrpc !== '2.0' || method !== 'tools/call' || typeof handler !== 'function' ||
          !['runId', 'agentId', 'principalId', 'decisionId', 'delegationId', 'purpose'].every(key =>
            typeof identity?.[key] === 'string' && identity[key].trim())) return reply(403, {});
      const result = await handler(params.arguments, Object.freeze(identity));
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error();
      return reply(200, { jsonrpc, id, result });
    } catch { return reply(502, {}); }
  };
}

// Load a host-selected manifest once. Requests never choose a filesystem path
// to open, and cannot observe subsequent edits or newly created files.
export async function createProxyFileHandler({ credential, bindings }) {
  const { registerGovernedTools } = await import('./tools.js');
  const { lstat } = await import('node:fs/promises');
  const { resolve, isAbsolute } = await import('node:path');
  const fields = ['agentId', 'principalId', 'purpose', 'delegationId', 'runId'];
  const key = identity => JSON.stringify(fields.map(field => identity[field]));
  const scopes = new Map();
  if (!Array.isArray(bindings) || !bindings.length) throw new TypeError('File bindings required');
  const levels = ['C0', 'C1', 'C2'];
  for (const { identity, workspaceRoot, files, maxClassification, maxFileBytes = 65536 } of bindings) {
    if (!fields.every(field => typeof identity?.[field] === 'string' && identity[field].trim()) ||
        scopes.has(key(identity)) || !levels.includes(maxClassification) || !Array.isArray(files) || !files.length ||
        files.length > 256 || !isAbsolute(workspaceRoot) || !Number.isSafeInteger(maxFileBytes) ||
        maxFileBytes < 1 || maxFileBytes > 1048576) throw new TypeError('Invalid workspace binding');
    let read;
    registerGovernedTools({ register(name, handler) { if (name === 'file_read') read = handler; } },
      { profile: { workspaceRoot, readOnly: true, maxFileBytes } });
    const snapshot = new Map();
    let total = 0;
    for (const { path, classification } of files) {
      // Restricted (C3) material is never served, whatever the binding says.
      if (!levels.includes(classification) || levels.indexOf(classification) > levels.indexOf(maxClassification))
        throw new TypeError('File classification exceeds the binding');
      if (typeof path !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(path) ||
          snapshot.has(path)) throw new TypeError('Invalid manifest entry');
      const info = await lstat(resolve(workspaceRoot, path));
      if (!info.isFile() || info.nlink !== 1) throw new TypeError('Expected a single-link regular file');
      const value = await read({ path });
      // Invalid UTF-8 decodes to U+FFFD. Refuse binaries instead of serving garbled text.
      if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f\ufffd]/.test(value)) throw new TypeError('Expected a text file');
      total += Buffer.byteLength(value);
      if (total > 4194304 || value.includes(credential)) throw new Error('Invalid workspace contents');
      snapshot.set(path, { value, classification });
    }
    scopes.set(key(identity), snapshot);
  }
  // Kognita treats this label as a floor and classifies the text itself.
  const result = (text, classification) => ({ content: [{ type: 'text', text }], _meta: { kognita: { classification } } });
  const scope = (args, identity) => {
    const files = scopes.get(key(identity));
    if (!files || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Denied');
    return files;
  };
  return createProxyToolHandler({ credential, tools: {
    file_read(args, identity) {
      const files = scope(args, identity);
      if (Object.keys(args).length !== 1 || !files.has(args.path)) throw new Error('Denied');
      const { value, classification } = files.get(args.path);
      return result(value, classification);
    },
    file_list(args, identity) {
      const files = scope(args, identity);
      if (Object.keys(args).length && !(Object.keys(args).length === 1 && args.path === '.'))
        throw new Error('Denied');
      // A name can disclose as much as its file, so the list takes the highest label.
      const highest = [...files.values()].map(file => file.classification).sort().at(-1);
      return result(JSON.stringify([...files.keys()].sort()), highest);
    }
  }});
}
