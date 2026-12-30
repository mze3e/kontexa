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
