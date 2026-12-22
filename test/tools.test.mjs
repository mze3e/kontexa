import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { GovernedToolDispatcher, registerGovernedTools, createEnvironmentProfile, validateEgressUrl, scrubSecrets, isSecretRef } from '../src/index.js';

async function setup(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'kontexa-tools-')); let outcome = 'ALLOW';
  const server = createServer(async (req, res) => { for await (const chunk of req) void chunk; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ outcome, decisionId: 'd', evidenceId: 'e', citations: ['c'] })); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: `http://127.0.0.1:${server.address().port}` });
  const profile = { workspaceRoot: dir, readOnly: false, allowedCommands: ['node'], allowedEnv: ['PATH'], timeoutMs: 1000, maxOutputBytes: 4096, maxFileBytes: 100, ...options.profile };
  const definitions = registerGovernedTools(dispatcher, { profile, secretResolver: options.secretResolver, fetch: options.fetch });
  return { dir, definitions, outcome: v => { outcome = v; }, call: (toolName, args) => dispatcher.dispatch({ toolName, args, context: { agentId: 'a', runId: 'r' } }), close: async () => { await new Promise(r => server.close(r)); await rm(dir, { recursive: true, force: true }); } };
}
test('file tools enforce containment, size and governance', async () => {
  const s = await setup(); try {
    s.outcome('DENY'); await assert.rejects(s.call('file_write', { path: 'x', content: 'hello' }));
    s.outcome('HUMAN_APPROVAL'); assert.equal((await s.call('file_write', { path: 'x', content: 'hello' })).status, 'suspended');
    s.outcome('ALLOW'); const result = await s.call('file_write', { path: 'x', content: 'hello' }); assert.equal(result.evidenceId, 'e');
    assert.equal((await s.call('file_read', { path: 'x' })).result, 'hello'); assert.deepEqual((await s.call('file_list', {})).result, ['x']);
    await assert.rejects(s.call('file_read', { path: '../x' })); await symlink(tmpdir(), join(s.dir, 'escape')); await assert.rejects(s.call('file_write', { path: 'escape/out', content: 'x' }));
    await assert.rejects(s.call('file_write', { path: 'large', content: 'x'.repeat(101) }));
  } finally { await s.close(); }
  const readOnly = await setup({ profile: { readOnly: true } }); try { await assert.rejects(readOnly.call('file_write', { path: 'x', content: 'x' })); } finally { await readOnly.close(); }
});
test('shell enforces allowlist, isolation of environment, secrets and limits', async () => {
  let resolutions = 0; const secret = 'example-sensitive-value'; const s = await setup({ secretResolver: { resolve: async () => { resolutions++; return secret; } }, profile: { timeoutMs: 300, maxOutputBytes: 200 } });
  try { s.outcome('HUMAN_APPROVAL'); await s.call('shell_execute', { command: 'node', args: [], secrets: { KEY: 'secret://one' } }); assert.equal(resolutions, 0); s.outcome('ALLOW');
    const result = await s.call('shell_execute', { command: 'node', args: ['-e', 'console.log(process.env.KEY, process.env.UNLISTED_TEST, process.argv[1]); console.error(process.env.KEY)', '$(literal)'], secrets: { KEY: 'secret://one' } }); assert.match(result.result.stdout, /\[REDACTED\] undefined \$\(literal\)/); assert.match(result.result.stderr, /\[REDACTED\]/); assert.equal(resolutions, 1);
    await assert.rejects(s.call('shell_execute', { command: '/usr/bin/node', args: [] })); await assert.rejects(s.call('shell_execute', { command: 'node', args: [], cwd: '..' })); await assert.rejects(s.call('shell_execute', { command: 'node', args: [], secrets: { KEY: 'raw' } }));
    await assert.rejects(s.call('shell_execute', { command: 'node', args: ['-e', 'setTimeout(()=>{},1000)'] }), /timed out/); await assert.rejects(s.call('shell_execute', { command: 'node', args: ['-e', 'console.log("x".repeat(500))'] }), /limit/);
  } finally { await s.close(); }
});
test('egress, redirects, secret scrubbing, timeout and caps', async () => {
  const profile = createEnvironmentProfile({ workspaceRoot: '.', allowedHosts: ['example.test'], allowedSchemes: ['https:'] });
  assert.equal(validateEgressUrl('https://sub.example.test/', profile).hostname, 'sub.example.test');
  for (const url of ['http://example.test', 'https://badexample.test', 'https://127.0.0.1', 'https://169.254.169.254', 'https://[::1]']) assert.throws(() => validateEgressUrl(url, profile));
  assert.throws(() => validateEgressUrl('https://example.test', createEnvironmentProfile({ workspaceRoot: '.' })));
  assert.equal(isSecretRef('secret://one'), true); assert.equal(isSecretRef('raw'), false); assert.deepEqual(scrubSecrets({ x: ['value', Buffer.from('value').toString('base64')] }, ['value']), { x: ['[REDACTED]', '[REDACTED]'] });
  let mode = 'ok'; const secret = 'secret-content'; const s = await setup({ profile: { allowedHosts: ['example.test'], timeoutMs: 80, maxOutputBytes: 30 }, secretResolver: { resolve: async () => secret }, fetch: async (_url, init) => { if (mode === 'redirect') return new Response(null, { status: 302, headers: { location: 'https://other.test/' } }); if (mode === 'timeout') return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('a')); } })); if (mode === 'large') return new Response('x'.repeat(31)); return new Response(init.headers.Authorization); } });
  try { assert.equal((await s.call('browser_fetch', { url: 'https://example.test', secretHeaders: { Authorization: 'secret://one' } })).result.body, '[REDACTED]'); for (mode of ['redirect', 'timeout', 'large']) await assert.rejects(s.call('browser_fetch', { url: 'https://example.test' })); await assert.rejects(s.call('browser_fetch', { url: 'https://example.test', secretHeaders: { Authorization: 'raw' } })); } finally { await s.close(); }
});

test('runtime gates tool execution and emits evidence without exposing resolved values', async () => {
  const { GovernedRuntime, EventStream } = await import('../src/index.js');
  let outcome = 'DENY', resolved = 0, completions = 0; const secret = 'runtime-secret-value'; const events = new EventStream(), observed = []; events.subscribe(event => observed.push(event));
  const server = createServer(async (req, res) => { let raw = ''; for await (const chunk of req) raw += chunk; const request = JSON.parse(raw); res.setHeader('content-type', 'application/json'); if (req.url === '/v1/decide') return res.end(JSON.stringify({ outcome, decisionId: 'd', evidenceId: 'e', citations: ['c'] })); completions++; if (completions % 2 === 1) return res.end(JSON.stringify({ governance: { decisionId: 'd', evidenceId: 'e', citations: ['c'] }, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 't', function: { name: 'browser_fetch', arguments: JSON.stringify({ url: 'https://example.test', secretHeaders: { Authorization: 'secret://credential' } }) } }] } }] })); assert.doesNotMatch(JSON.stringify(request), new RegExp(secret)); res.end(JSON.stringify({ governance: { decisionId: 'd', evidenceId: 'e', citations: ['c'] }, choices: [{ message: { role: 'assistant', content: 'done' } }] })); });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); const url = `http://127.0.0.1:${server.address().port}`;
  try { const dispatcher = new GovernedToolDispatcher({ proxyUrl: url }); const definitions = registerGovernedTools(dispatcher, { profile: { workspaceRoot: '.', allowedHosts: ['example.test'] }, secretResolver: { resolve: async () => { resolved++; return secret; } }, fetch: async (_url, init) => new Response(init.headers.Authorization) }); const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'case', authorityLevel: 'Draft', stepCap: 3 }, gateway: new (await import('../src/index.js')).KognitaGatewayClient({ gatewayUrl: url }), dispatcher, events });
    await assert.rejects(runtime.run({ model: 'm', messages: [], tools: definitions })); assert.equal(resolved, 0);
    completions = 0; outcome = 'HUMAN_APPROVAL'; assert.equal((await runtime.run({ model: 'm', messages: [], tools: definitions })).status, 'suspended'); assert.equal(resolved, 0);
    completions = 0; outcome = 'ALLOW'; assert.equal((await runtime.run({ model: 'm', messages: [], tools: definitions })).status, 'finished'); assert.equal(resolved, 1); assert.ok(observed.some(e => e.type === 'TOOL_CALL_END' && e.evidenceId === 'e')); assert.doesNotMatch(JSON.stringify(observed), new RegExp(secret));
  } finally { await new Promise(r => server.close(r)); }
});
