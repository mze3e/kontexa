import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { GovernedToolDispatcher, KognosClient, registerKognosTools, FIRM_BRAIN_TOOLS } from '../src/index.js';
import { createEnvironmentProfile } from '../src/sandbox.js';

test('Firm Brain tools pass through decision and MCP proxy', async t => {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const part of req) body += part;
    const data = JSON.parse(body); calls.push([req.url, data]); res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/decide') res.end(JSON.stringify({ outcome: 'ALLOW', decisionId: 'd', evidenceId: 'e', citations: ['e'] }));
    else res.end(JSON.stringify({ jsonrpc: '2.0', id: data.id, result: { citations: [{ ref: 'r' }], text: 'answer' } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const options = { proxyUrl: `${url}/mcp`, profile: { workspaceRoot: process.cwd(), allowedHosts: [`127.0.0.1:${server.address().port}`], allowedSchemes: ['http:'], allowPrivateNetwork: true } };
  const defs = registerKognosTools(dispatcher, options);
  assert.deepEqual(defs.map(d => d.function.name), FIRM_BRAIN_TOOLS);
  assert.ok(defs.every(d => d.type === 'function' && Array.isArray(d.function.parameters.required)));
  const client = new KognosClient({ dispatcher, ...options });
  const context = { agentId: 'a', runId: 'r', purpose: 'research', workloadToken: 'credential-value' };
  for (const name of FIRM_BRAIN_TOOLS) {
    const args = ({ propose: { kind: 'working', payload: { note: 'text' } }, get_playbook: { key: 'key' }, resolve_source: { question_class: 'question' }, get_passage: { ref: 'ref' } })[name] ?? {};
    const result = await client.call(name, args, context);
    assert.equal(result.status, 'executed'); assert.deepEqual(result.result.sourceCitations, [{ ref: 'r' }]);
  }
  assert.equal(calls.length, 18); assert.ok(calls.every(([path], i) => path === (i % 2 ? '/mcp' : '/v1/decide')));
  await assert.rejects(client.call('delete', {}, context));
  await assert.rejects(client.call('health', {}, { ...context, purpose: '' }));
});

const refs = { decisionId: 'decision', evidenceId: 'evidence', citations: ['governance-ref'] };
const context = { principalId: 'alice', agentId: 'agent', runId: 'run', purpose: 'research', workloadToken: 'workload-secret-123' };
async function fixture(t, options = {}) {
  const requests = []; let chats = 0; const events = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const part of req) raw += part;
    const body = JSON.parse(raw || '{}'); requests.push({ path: req.url, body, headers: req.headers });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/mcp') {
      if (options.mcp) return options.mcp(req, res, body);
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: options.result ?? { text: `answer ${context.workloadToken}`, citations: [{ ref: 'source-1' }], provenance: { source: 'document' } } }));
    }
    if (options.delegationId && req.url === '/v1/chat/completions') res.setHeader('x-kognita-governance', 'required');
    if (req.url === '/v1/chat/completions' && options.chatGate && chats > 0) await options.chatGate();
    if (req.url === '/v1/chat/completions') return res.end(JSON.stringify({ governance: { ...refs, outcome: 'ALLOW' }, choices: [{ message: ++chats === 1 ? { role: 'assistant', tool_calls: [{ id: 'call', function: { name: options.tool ?? 'get_context_pack', arguments: JSON.stringify(options.args ?? { purpose: 'research' }) } }] } : { role: 'assistant', content: 'completed' } }] }));
    if (req.url.endsWith('/verify')) return res.end(JSON.stringify({ ...body, approved: true, approvalId: 'approval' }));
    if (req.url === '/v1/decide') {
      const outcome = body.approval ? 'ALLOW' : (options.outcome ?? 'ALLOW');
      return res.end(JSON.stringify({ ...refs, outcome, ...(outcome === 'HUMAN_APPROVAL' ? { approvalId: 'approval' } : {}), ...(body.approval ? { approval: { approved: true, approver: 'human', decisionId: refs.decisionId, evidenceId: refs.evidenceId, runId: body.runId, agentId: body.agentId, toolName: body.toolName, argumentsHash: body.argumentsHash } } : {}) }));
    }
    res.writeHead(404); res.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const config = { ...(options.delegationId ? { delegationId: options.delegationId, allowWrites: options.allowWrites ?? false } : {}), proxyUrl: `${url}/mcp`, profile: { workspaceRoot: process.cwd(), allowedHosts: [`127.0.0.1:${server.address().port}`], allowedSchemes: ['http:'], allowPrivateNetwork: true, timeoutMs: options.timeoutMs ?? 70, maxOutputBytes: 1024, maxFileBytes: options.maxFileBytes ?? 256 } };
  const definitions = registerKognosTools(dispatcher, config);
  const client = new KognosClient({ dispatcher, ...config });
  return { url, dispatcher, config, definitions, client, requests, events };
}

test('Kognos identity, tool allowlist and egress fail closed', async t => {
  const f = await fixture(t);
  for (const key of ['purpose', 'workloadToken']) for (const value of [undefined, '', '   ']) await assert.rejects(f.client.call('health', {}, { ...context, [key]: value }));
  for (const name of ['delete', 'file_write', 'unknown']) await assert.rejects(f.client.call(name, {}, context), /not allowed/);
  assert.throws(() => new KognosClient({ ...f.config, dispatcher: f.dispatcher, proxyUrl: 'https://blocked.example/mcp' }));
  assert.throws(() => new KognosClient({ ...f.config, dispatcher: f.dispatcher, proxyUrl: f.url.replace('http://', 'http://user:pass@') }));
  assert.equal(f.requests.length, 0);
});

test('Kognos governance denies and escalates without invoking MCP', async t => {
  for (const outcome of ['DENY', 'ESCALATE']) {
    const f = await fixture(t, { outcome });
    await assert.rejects(f.client.call('health', {}, context), new RegExp(outcome.toLowerCase()));
    assert.equal(f.requests.filter(r => r.path === '/mcp').length, 0);
  }
});

test('Kognos MCP transport failures are bounded and sanitized', async t => {
  const cases = [
    (_req, res) => { res.writeHead(500); res.end(context.workloadToken); },
    (_req, res, body) => res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { message: context.workloadToken } })),
    (_req, res) => res.end('{bad'),
    (_req, res) => { res.write('{'); },
    (_req, res) => res.end('x'.repeat(2048))
  ];
  for (const mcp of cases) {
    const f = await fixture(t, { mcp });
    await assert.rejects(f.client.call('health', {}, context), error => { assert.equal(error.message, 'Kognos MCP request failed'); assert.ok(!JSON.stringify(error).includes(context.workloadToken)); return true; });
  }
});

test('memory proposals validate before governance and never write local files', async t => {
  const f = await fixture(t);
  for (const [kind, payload] of [['bad', {}], ['working', null], ['working', []], ['working', { bypass: true }], ['working', { nested: { direct_write: true } }], ['working', { text: 'x'.repeat(300) }]]) await assert.rejects(f.client.proposeMemory(kind, payload, context));
  await assert.rejects(f.client.call('propose', { kind: 'working', payload: {}, bypass: true }, context));
  assert.equal(f.requests.length, 0);
  const { mkdtemp, readdir, rm } = await import('node:fs/promises'); const { join } = await import('node:path'); const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'kontexa-memory-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await f.client.proposeMemory('working', { path: join(dir, 'memory.json'), note: 'proposal' }, context);
  assert.deepEqual(await readdir(dir), []);
});

test('runtime propagates Kognos citations and scrubs echoed workload credentials', async t => {
  const { GovernedRuntime, KognitaGatewayClient, EventStream } = await import('../src/index.js');
  for (const result of [{ text: `answer ${context.workloadToken}`, citations: [{ ref: 'source-1' }], provenance: { source: 'doc' } }, { text: 'no references' }]) {
    const f = await fixture(t, { result }); const stream = new EventStream(); stream.subscribe(e => f.events.push(e));
    const runtime = new GovernedRuntime({ manifest: { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: f.url, delegationId: f.config.delegationId }), dispatcher: f.dispatcher, events: stream });
    assert.equal((await runtime.run({ model: 'model', messages: [], tools: f.definitions, ...context })).status, 'finished');
    const chat = f.requests.filter(r => r.path === '/v1/chat/completions'); assert.equal(chat.length, 2); assert.deepEqual(chat[0].body.tools, f.definitions);
    const toolResult = JSON.parse(chat[1].body.messages.find(m => m.role === 'tool').content);
    const end = f.events.find(e => e.type === 'TOOL_CALL_END');
    assert.deepEqual(end.citations, ['governance-ref']); assert.deepEqual(end.sourceCitations, toolResult.sourceCitations); assert.deepEqual(toolResult.sourceCitations, result.citations ? [{ ref: 'source-1' }] : []);
    assert.ok(!JSON.stringify(toolResult).includes(context.workloadToken)); assert.ok(!JSON.stringify(f.events).includes(context.workloadToken));
  }
});

test('proposal approval suspends with a readable card and resumes with fresh credential', async t => {
  const { GovernedRuntime, KognitaGatewayClient, EventStream, InMemoryCheckpointStore, ApprovalInbox } = await import('../src/index.js');
  const f = await fixture(t, { outcome: 'HUMAN_APPROVAL', tool: 'propose', args: { kind: 'working', payload: { note: 'remember this', password: 'hidden' } } });
  const store = new InMemoryCheckpointStore(); const stream = new EventStream(); stream.subscribe(e => f.events.push(e));
  const runtime = new GovernedRuntime({ manifest: { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: f.url, delegationId: f.config.delegationId }), dispatcher: f.dispatcher, checkpointStore: store, events: stream });
  const suspended = await runtime.run({ model: 'model', messages: [], ...context }); assert.equal(suspended.status, 'suspended'); assert.equal(f.requests.filter(r => r.path === '/mcp').length, 0);
  const record = await store.get(suspended.checkpoint.checkpointId); const inbox = new ApprovalInbox({ checkpointStore: store, gateway: runtime.gateway }); const [card] = await inbox.list();
  assert.equal(card.redactedArguments.kind, 'working'); assert.match(card.redactedArguments.payloadPreview, /remember this/); assert.doesNotMatch(card.redactedArguments.payloadPreview, /hidden/);
  assert.ok(card.redactedArguments.payloadBytes > 0); assert.equal(card.decisionId, 'decision'); assert.equal(card.evidenceId, 'evidence'); assert.ok(!JSON.stringify(record).includes(context.workloadToken)); assert.ok(!JSON.stringify(f.events).includes(context.workloadToken));
  assert.equal((await runtime.resumeFromCheckpoint(record.checkpointId, 'proof', { workloadToken: context.workloadToken })).status, 'finished');
  assert.equal(f.requests.filter(r => r.path === '/mcp').length, 1); assert.ok(!JSON.stringify(f.events).includes(context.workloadToken));
});

test('strict validation, purpose binding and transport metadata', async t => {
  const f = await fixture(t, { mcp: (_req, res, body) => { res.setHeader('content-type', 'text/event-stream'); res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ citations: ['source-ref'], source: 'email' }) }] } })}\n\n`); } });
  const invalid = { whoami: { extra: true }, get_truth_map: { extra: true }, health: { extra: true }, get_context_pack: { purpose: 'other' }, get_playbook: {}, resolve_source: {}, get_passage: {}, list_signals_since: { limit: -1 }, propose: { kind: 'wrong', payload: {} } };
  for (const [name, args] of Object.entries(invalid)) await assert.rejects(f.client.call(name, args, context));
  assert.equal(f.requests.length, 0);
  const response = await f.client.call('get_context_pack', {}, context);
  assert.deepEqual(response.result.sourceCitations, ['source-ref']);
  const decision = f.requests.find(r => r.path === '/v1/decide'); const mcp = f.requests.find(r => r.path === '/mcp');
  assert.equal(decision.body.workloadToken, undefined); assert.equal(mcp.body.params._meta.workloadToken, undefined);
  assert.equal(mcp.body.params.arguments.purpose, context.purpose); assert.equal(mcp.body.params._meta.decisionId, 'decision'); assert.equal(mcp.body.params._meta.argumentsHash, decision.body.argumentsHash);
  assert.match(mcp.headers.accept, /text\/event-stream/); assert.equal(mcp.headers['mcp-protocol-version'], '2025-03-26'); assert.equal(mcp.headers.authorization, `Bearer ${context.workloadToken}`);
  assert.throws(() => new KognosClient({ ...f.config, dispatcher: f.dispatcher, proxyUrl: `${f.url}/mcp?key=x` }));
  assert.throws(() => new KognosClient({ ...f.config, dispatcher: f.dispatcher, proxyUrl: `${f.url}/mcp#fragment` }));
});

test('proxy governance denials are not handler failures', async t => {
  const f = await fixture(t, { mcp: (_req, res, body) => res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { data: { governance: { outcome: 'DENY' } } } })) });
  await assert.rejects(f.client.call('health', {}, context), error => error.outcome === 'DENY' && error.evolveBoundary === 'Never do');
});

test('proxy can require human approval', async t => {
  const f = await fixture(t, { mcp: (_req, res, body) => res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { governance: { outcome: 'HUMAN_APPROVAL', approvalId: 'proxy-approval' } } })) });
  const result = await f.client.call('health', {}, context);
  assert.equal(result.status, 'suspended'); assert.equal(result.checkpoint.approvalId, 'proxy-approval');
});

test('context is frozen across the asynchronous decision', async t => {
  let release; let entered; const gate = new Promise(resolve => { release = resolve; }); const arrival = new Promise(resolve => { entered = resolve; }); let body, observed;
  const server = createServer(async (req, res) => { let raw = ''; for await (const chunk of req) raw += chunk; body = JSON.parse(raw); entered(); await gate; res.end(JSON.stringify({ outcome: 'ALLOW', decisionId: 'd', evidenceId: 'e', citations: ['c'] })); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => server.close());
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: `http://127.0.0.1:${server.address().port}` }); dispatcher.register('test', (_args, ctx) => { observed = ctx; });
  const ctx = { agentId: 'a', runId: 'r', purpose: 'original', toolName: 'forged', arguments: {}, argumentsHash: 'forged' };
  const pending = dispatcher.dispatch({ toolName: 'test', args: { value: 1 }, context: ctx }); await arrival; ctx.purpose = 'changed'; release(); await pending;
  assert.equal(body.toolName, 'test'); assert.deepEqual(body.arguments, { value: 1 }); assert.notEqual(body.argumentsHash, 'forged'); assert.equal(observed.purpose, 'original'); assert.ok(Object.isFrozen(observed));
});

test('proxy governance in structured and text MCP responses suspends runtime', async t => {
  const { GovernedRuntime, KognitaGatewayClient, InMemoryCheckpointStore } = await import('../src/index.js');
  for (const result of [{ structuredContent: { governance: { decision: 'HUMAN_APPROVAL', approvalId: 'proxy' } } }, { isError: true, content: [{ type: 'text', text: JSON.stringify({ governance: { status: 'HUMAN_APPROVAL', approvalId: 'proxy' } }) }] }]) {
    const f = await fixture(t, { result, tool: 'health', args: {} }); const store = new InMemoryCheckpointStore();
    const runtime = new GovernedRuntime({ manifest: { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: f.url, delegationId: f.config.delegationId }), dispatcher: f.dispatcher, checkpointStore: store });
    const outcome = await runtime.run({ model: 'm', messages: [], ...context }); assert.equal(outcome.status, 'suspended'); assert.equal((await store.get(outcome.checkpoint.checkpointId)).approvalId, 'proxy');
  }
});

test('text MCP governance denial retains its typed boundary', async t => {
  const f = await fixture(t, { result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ governance: { decision: 'DENY' } }) }] } });
  await assert.rejects(f.client.call('health', {}, context), e => e.outcome === 'DENY' && e.evolveBoundary === 'Never do' && !e.handlerFailed);
});

test('resumed proposal is recorded before stalled model turn and carries deterministic idempotency key', async t => {
  const { GovernedRuntime, KognitaGatewayClient, InMemoryCheckpointStore } = await import('../src/index.js'); const { createHash } = await import('node:crypto');
  let release, arrived; const gate = new Promise(r => { release = r; }); const arrival = new Promise(r => { arrived = r; });
  const f = await fixture(t, { outcome: 'HUMAN_APPROVAL', tool: 'propose', args: { kind: 'working', payload: { note: 'ok' } }, chatGate: async () => { arrived(); await gate; } });
  const store = new InMemoryCheckpointStore(); const runtime = new GovernedRuntime({ manifest: { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: f.url, delegationId: f.config.delegationId }), dispatcher: f.dispatcher, checkpointStore: store });
  const id = (await runtime.run({ model: 'm', messages: [], ...context })).checkpoint.checkpointId; const original = await store.get(id);
  const pending = runtime.resumeFromCheckpoint(id, 'proof', { workloadToken: context.workloadToken }); await arrival;
  try { assert.equal((await store.get(id)).status, 'resumed'); await assert.rejects(store.recoverResuming(id, 0), /conflict/); await assert.rejects(runtime.resumeFromCheckpoint(id, 'proof', { workloadToken: context.workloadToken }), /not pending/);
    const mcp = f.requests.find(r => r.path === '/mcp'); assert.equal(mcp.body.params._meta.idempotencyKey, createHash('sha256').update(`${id}:${original.decisionId}:${original.argumentsHash}`).digest('hex')); assert.equal(f.requests.filter(r => r.path === '/mcp').length, 1);
    for (const req of f.requests.filter(r => ['/mcp', '/v1/decide'].includes(r.path))) { assert.ok(!JSON.stringify(req.body).includes(context.workloadToken)); assert.equal(req.headers.authorization, `Bearer ${context.workloadToken}`); }
  } finally { release(); } assert.equal((await pending).status, 'finished');
});

test('resume rejects changed proxy URL and identity envelope', async t => {
  const { GovernedRuntime, KognitaGatewayClient, InMemoryCheckpointStore } = await import('../src/index.js');
  const f = await fixture(t, { outcome: 'HUMAN_APPROVAL', tool: 'health', args: {} }); const store = new InMemoryCheckpointStore(); const manifest = { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 }; const gateway = new KognitaGatewayClient({ gatewayUrl: f.url, delegationId: f.config.delegationId });
  const runtime = new GovernedRuntime({ manifest, gateway, dispatcher: f.dispatcher, checkpointStore: store }); const id = (await runtime.run({ model: 'm', messages: [], ...context, subject: 's', location: 'l', principalId: 'p' })).checkpoint.checkpointId;
  for (const key of ['purpose', 'subject', 'location', 'principalId']) await assert.rejects(runtime.resumeFromCheckpoint(id, 'proof', { [key]: 'different' }), /mismatch/);
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: f.url }); registerKognosTools(dispatcher, { ...f.config, proxyUrl: `${f.url}/other` }); const changed = new GovernedRuntime({ manifest, gateway, dispatcher, checkpointStore: store }); await assert.rejects(changed.resumeFromCheckpoint(id, 'proof'), /profile mismatch/); assert.equal((await store.get(id)).status, 'pending');
});

test('invalid proposal is a sanitized tool error and permits model correction', async t => {
  const { GovernedRuntime, KognitaGatewayClient, EventStream } = await import('../src/index.js'); const f = await fixture(t, { tool: 'propose', args: { kind: 'bad', payload: { password: 'secret' } } }); const stream = new EventStream(); stream.subscribe(e => f.events.push(e));
  const runtime = new GovernedRuntime({ manifest: { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: f.url, delegationId: f.config.delegationId }), dispatcher: f.dispatcher, events: stream }); assert.equal((await runtime.run({ model: 'm', messages: [], ...context })).status, 'finished');
  const message = f.requests.filter(r => r.path === '/v1/chat/completions')[1].body.messages.find(m => m.role === 'tool'); assert.match(message.content, /Invalid tool arguments/); assert.doesNotMatch(message.content, /secret/); assert.ok(!f.events.some(e => e.type === 'RUN_ERROR'));
});

test('proposal previews report original bytes, truncation and scrub strings in cards and events', async t => {
  const { GovernedRuntime, KognitaGatewayClient, InMemoryCheckpointStore, EventStream } = await import('../src/index.js');
  for (const length of [400, 9000]) { const payload = { text: `${'ordinary text '.repeat(Math.ceil(length / 14))} password=hidden-value`, note: context.workloadToken }; const f = await fixture(t, { outcome: 'HUMAN_APPROVAL', tool: 'propose', args: { kind: 'working', payload }, maxFileBytes: 20000 }); const store = new InMemoryCheckpointStore(); const events = new EventStream(); events.subscribe(e => f.events.push(e)); const runtime = new GovernedRuntime({ manifest: { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: f.url, delegationId: f.config.delegationId }), dispatcher: f.dispatcher, checkpointStore: store, events });
    const id = (await runtime.run({ model: 'm', messages: [], ...context })).checkpoint.checkpointId; const card = (await store.get(id)).redactedArguments; assert.equal(card.payloadBytes, Buffer.byteLength(JSON.stringify(payload))); assert.equal(card.truncated, length > 8192); if (length < 8192) assert.ok(card.payloadPreview.length > 200); assert.doesNotMatch(JSON.stringify(card), /hidden-value|workload-secret-123/); assert.doesNotMatch(JSON.stringify(f.events.find(e => e.type === 'TOOL_CALL_ARGS')), /hidden-value|workload-secret-123/);
  }
});

test('mounted reads require proxy release and never trust a remote binding flag', async () => {
  const url = 'http://127.0.0.1:9021';
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  dispatcher.decision = async () => { throw new Error('legacy path'); };
  const replies = [undefined, { ...refs, outcome: 'DENY' }, { ...refs, outcome: 'ALLOW' }];
  const client = new KognosClient({ dispatcher, proxyUrl: url + '/mcp', delegationId: 'grant',
    profile: { workspaceRoot: process.cwd(), allowedHosts: ['127.0.0.1:9021'], allowedSchemes: ['http:'], allowPrivateNetwork: true },
    fetch: async (target, { body, headers }) => {
      assert.equal(target, url + '/mcp');
      assert.equal(headers.agent_credential, context.workloadToken);
      assert.equal(headers.delegation_id, 'grant');
      assert.equal(headers.run_id, context.runId);
      assert.equal(headers.Authorization, undefined);
      assert.ok(!body.includes(context.workloadToken));
      return Response.json({ jsonrpc: '2.0', id: JSON.parse(body).id, result: { _meta: { governance: replies.shift() } } });
    } });
  client.register();
  await assert.rejects(client.call('whoami', {}, context));
  await assert.rejects(client.call('whoami', {}, context));
  assert.equal((await client.call('whoami', {}, context)).status, 'executed');
  let ran = false;
  dispatcher.register('other', () => { ran = true; }, undefined, undefined, undefined, { bindingType: 'remote' });
  await assert.rejects(dispatcher.dispatch({ toolName: 'other', args: {}, context }));
  assert.equal(ran, false);
});

test('mounted holds suspend, retries carry the checkpoint and refusals stay classified', async t => {
  const outcomes = ['HUMAN_APPROVAL', 'ALLOW', 'DENY', 'ESCALATE'];
  const f = await fixture(t, { delegationId: 'grant', mcp(req, res, body) {
    const outcome = outcomes.shift();
    const governance = { ...refs, outcome, approvalId: 'ticket', expiresAt: '2099-01-01T00:00:00Z' };
    const reply = outcome === 'ALLOW' ? { result: { _meta: { governance } } }
      : { error: { code: -32003, message: outcome, data: governance } };
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, ...reply }));
  } });
  const held = await f.client.call('whoami', {}, context);
  assert.equal(held.status, 'suspended');
  assert.equal(held.checkpoint.approvalId, 'ticket');
  assert.equal(held.checkpoint.expiresAt, '2099-01-01T00:00:00Z');
  assert.equal((await f.client.call('whoami', {}, context, { ...held.checkpoint, idempotencyKey: 'once' })).status, 'executed');
  const meta = f.requests[1].body.params._meta;
  assert.equal(meta.argumentsHash, held.checkpoint.argumentsHash);
  assert.equal(meta.approvalId, 'ticket');
  assert.equal(meta.idempotencyKey, 'once');
  for (const [outcome, evolveBoundary] of [['DENY', 'Never do'], ['ESCALATE', 'Escalate']]) {
    await assert.rejects(f.client.call('whoami', {}, context), { outcome, evolveBoundary, ...refs });
  }
  assert.ok(f.requests.every(req => req.path === '/mcp'));
});

test('a mounted timeout becomes a failed tool result in the runtime', async t => {
  const { GovernedRuntime, KognitaGatewayClient } = await import('../src/index.js');
  const f = await fixture(t, { delegationId: 'grant', mcp() {} });
  const runtime = new GovernedRuntime({
    manifest: { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 },
    gateway: new KognitaGatewayClient({ gatewayUrl: f.url, delegationId: f.config.delegationId }), dispatcher: f.dispatcher
  });
  const outcome = await runtime.run({ model: 'm', messages: [], tools: f.definitions, ...context });
  assert.equal(outcome.status, 'finished');
  const last = f.requests.at(-1).body.messages.at(-1);
  assert.equal(last.role, 'tool');
  assert.match(last.content, /Kognos MCP request failed/);
});

test('mounted timeout claims the continuation and stops ambiguous writes', async t => {
  const f = await fixture(t, { delegationId: 'grant', allowWrites: true, mcp() {} });
  let claims = 0;
  const beforeHandler = async () => { claims++; };
  await assert.rejects(f.dispatcher.dispatch({ toolName: 'whoami', args: {}, context, beforeHandler }),
    { handlerFailed: true });
  assert.equal(claims, 1);
  await assert.rejects(f.dispatcher.dispatch({ toolName: 'propose', args: { kind: 'working', payload: {} },
    context, beforeHandler }), error => !error.handlerFailed && /outcome unknown/.test(error.message));
  assert.equal(claims, 2);
});

test('application preview keeps the proposal ID and bounds the payload', async t => {
  const { GovernedRuntime, KognitaGatewayClient, InMemoryCheckpointStore } = await import('../src/index.js');
  const f = await fixture(t, { delegationId: 'grant', allowWrites: true, tool: 'apply_proposal', maxFileBytes: 20000,
    args: { proposal_id: 'p1', kind: 'relationship', payload: { text: 'x'.repeat(9000) } },
    mcp(req, res, body) {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32003, message: 'hold',
        data: { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'ticket', expiresAt: '2099-01-01T00:00:00Z' } } }));
    } });
  const store = new InMemoryCheckpointStore();
  const runtime = new GovernedRuntime({
    manifest: { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 },
    gateway: new KognitaGatewayClient({ gatewayUrl: f.url, delegationId: f.config.delegationId }), dispatcher: f.dispatcher, checkpointStore: store
  });
  const result = await runtime.run({ model: 'm', messages: [], ...context });
  const card = (await store.get(result.checkpoint.checkpointId)).redactedArguments;
  assert.equal(card.proposal_id, 'p1');
  assert.equal(card.payloadPreview.length, 8192);
  assert.equal(card.truncated, true);
});

test('resumed mounted read timeout consumes its checkpoint exactly once', async t => {
  const { GovernedRuntime, KognitaGatewayClient, InMemoryCheckpointStore } = await import('../src/index.js');
  let calls = 0;
  const f = await fixture(t, { delegationId: 'grant', tool: 'whoami', args: {},
    mcp(req, res, body) {
      if (++calls > 1) return;
      const data = { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'approval', expiresAt: '2099-01-01T00:00:00Z' };
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32003, message: 'hold', data } }));
    } });
  const store = new InMemoryCheckpointStore();
  const runtime = new GovernedRuntime({
    manifest: { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 },
    gateway: new KognitaGatewayClient({ gatewayUrl: f.url, delegationId: f.config.delegationId }), dispatcher: f.dispatcher, checkpointStore: store
  });
  const { checkpoint } = await runtime.run({ model: 'm', messages: [], ...context });
  const resume = () => runtime.resumeFromCheckpoint(checkpoint.checkpointId, 'proof', { workloadToken: context.workloadToken });
  const pending = store.items[checkpoint.checkpointId].resumePayload.pending;
  for (const field of ['agentId', 'runId', 'toolName', 'argumentsHash', 'approvalId', 'decisionId', 'evidenceId']) {
    const old = pending[field];
    pending[field] = 'unrelated';
    await assert.rejects(resume(), /Invalid mounted checkpoint/);
    pending[field] = old;
    assert.equal(calls, 1);
  }
  assert.equal((await resume()).status, 'finished');
  assert.equal((await store.get(checkpoint.checkpointId)).status, 'resumed');
  await assert.rejects(resume(), /not pending/);
  assert.equal(calls, 2);
});

test('custom application handlers can hold without a payload', async t => {
  const { GovernedRuntime, KognitaGatewayClient, InMemoryCheckpointStore } = await import('../src/index.js');
  const f = await fixture(t, { outcome: 'HUMAN_APPROVAL', tool: 'apply_proposal', args: { ref: 'custom' } });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: f.url });
  dispatcher.register('apply_proposal', async () => assert.fail('approval required'));
  const store = new InMemoryCheckpointStore();
  const runtime = new GovernedRuntime({
    manifest: { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 },
    gateway: new KognitaGatewayClient({ gatewayUrl: f.url, delegationId: f.config.delegationId }), dispatcher, checkpointStore: store
  });
  const { checkpoint } = await runtime.run({ model: 'm', messages: [], ...context });
  assert.deepEqual((await store.get(checkpoint.checkpointId)).redactedArguments, { ref: 'custom' });
});

for (const persisted of [false, true]) test('successor save failure with persisted=' + persisted, async t => {
  const { GovernedRuntime, KognitaGatewayClient, InMemoryCheckpointStore } = await import('../src/index.js');
  let calls = 0;
  const f = await fixture(t, { delegationId: 'grant', allowWrites: true, tool: 'propose', args: { kind: 'relationship', payload: {} },
    mcp(req, res, body) {
      const data = { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: ++calls === 1 ? 'approval' : 'next',
        expiresAt: '2099-01-01T00:00:00Z' };
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32003, message: 'hold', data } }));
    } });
  class Store extends InMemoryCheckpointStore {
    async save(record) {
      if (calls === 2) {
        if (persisted) await super.save(record);
        throw new Error('storage failed');
      }
      return super.save(record);
    }
  }
  const store = new Store();
  const runtime = new GovernedRuntime({
    manifest: { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 },
    gateway: new KognitaGatewayClient({ gatewayUrl: f.url, delegationId: f.config.delegationId }), dispatcher: f.dispatcher, checkpointStore: store
  });
  const { checkpoint } = await runtime.run({ model: 'm', messages: [], ...context });
  const resume = () => runtime.resumeFromCheckpoint(checkpoint.checkpointId, 'proof', { workloadToken: context.workloadToken });
  await assert.rejects(resume(), /storage failed/);
  const original = await store.get(checkpoint.checkpointId);
  if (persisted) {
    assert.equal(original.status, 'resumed');
    assert.equal((await store.findByApprovalId('next')).status, 'pending');
    await assert.rejects(resume(), /not pending/);
    return;
  }
  assert.ok(original.resumePayload);
  assert.ok(['pending', 'approved'].includes(original.status));
  assert.equal((await resume()).status, 'suspended');
  assert.equal((await store.get(checkpoint.checkpointId)).status, 'resumed');
});

test('read-only mounts cannot send proposals and ALLOW needs both references', async t => {
  const responses = [{ decisionId: 'd' }, { evidenceId: 'e' }];
  const f = await fixture(t, { delegationId: 'grant', mcp(req, res, body) {
    const governance = { outcome: 'ALLOW', ...responses.shift(), citations: ['policy'] };
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { _meta: { governance } } }));
  } });
  const writable = new KognosClient({ dispatcher: f.dispatcher, ...f.config, allowWrites: true });
  assert.notEqual(f.client.profileHash, writable.profileHash);
  assert.deepEqual(f.client.tools, ['whoami', 'get_context_pack', 'get_passage']);
  for (const name of ['propose', 'apply_proposal', 'propose']) {
    await assert.rejects(f.client.call(name, {}, context), /not allowed/);
  }
  assert.equal(f.requests.length, 0);
  for (let i = 0; i < 2; i++) await assert.rejects(f.client.call('whoami', {}, context));
});

test('mounted refusal never records a credential in citations', async t => {
  const f = await fixture(t, { delegationId: 'grant', mcp(req, res, body) {
    const data = { ...refs, outcome: 'DENY', citations: [context.workloadToken, 'policy'] };
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32003, message: 'hold', data } }));
  } });
  await assert.rejects(f.client.call('whoami', {}, context), error =>
    error.outcome === 'DENY' && !JSON.stringify(error.citations).includes(context.workloadToken));
});

test('confirmed credential refusal preserves normalized references and safe citations', async t => {
  const f = await fixture(t, { delegationId: 'grant', allowWrites: true, mcp(req, res, body) {
    res.statusCode = 403;
    const data = { decisionId: 12, evidenceId: 34, outcome: 'DENY', credentialRejected: true,
      citations: ['policy', context.workloadToken] };
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32003, data } }));
  } });
  await assert.rejects(f.client.call('propose', { kind: 'working', payload: {} }, context), error =>
    error.decisionId === '12' && error.evidenceId === '34' && error.citations.includes('policy') &&
    !JSON.stringify(error.citations).includes(context.workloadToken));
});

test('retryable mounted write cannot lend steps before final release', async t => {
  const { GovernedRuntime, KognitaGatewayClient, InMemoryCheckpointStore } = await import('../src/index.js');
  const handles = [];
  let count = 0;
  const f = await fixture(t, { delegationId: 'grant', allowWrites: true, tool: 'propose',
    args: { kind: 'working', payload: {} }, mcp(req, res, body) {
      if (count++) handles.push(runtime.getActiveRunHandle(context.runId));
      res.statusCode = 403;
      const data = count === 1 ? { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'ticket',
        expiresAt: '2099-01-01T00:00:00Z' } : { ...refs, outcome: 'DENY', credentialRejected: true };
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32003, data } }));
    } });
  const store = new InMemoryCheckpointStore();
  const runtime = new GovernedRuntime({
    manifest: { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 },
    gateway: new KognitaGatewayClient({ gatewayUrl: f.url, delegationId: f.config.delegationId }), dispatcher: f.dispatcher, checkpointStore: store
  });
  const { checkpoint } = await runtime.run({ model: 'm', messages: [], ...context });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(runtime.resumeFromCheckpoint(checkpoint.checkpointId, 'retry',
      { workloadToken: context.workloadToken }), /did not start/);
  }
  assert.deepEqual(handles, [undefined, undefined]);
});

test('only a bound proxy proof can release a preclaimed write', async t => {
  let variant;
  const f = await fixture(t, { timeoutMs: 3000, delegationId: "grant", allowWrites: true, mcp(req, res, body) {
    const data = { ...refs, writeNotStarted: true, citations: [context.workloadToken] };
    const reply = { jsonrpc: '2.0', id: body.id, error: { code: -32002, data } };
    res.statusCode = 502;
    variant(reply, data, res);
    res.end(JSON.stringify(reply));
  } });
  for (const [expected, mutate] of [
    [1, () => {}], [0, reply => { reply.id = 'wrong'; }],
    [0, reply => { reply.jsonrpc = '1.0'; }], [0, reply => { reply.result = {}; }],
    [0, reply => { reply.error.code = -32003; }], [0, (_, data) => { delete data.decisionId; }],
    [0, (_, data) => { delete data.evidenceId; }], [0, (_, data) => { data.writeNotStarted = 'true'; }],
    [0, (_, data) => { data.outcome = 'ALLOW'; }], [0, (_, data, res) => { res.statusCode = 500; }],
    [0, (_, data) => { data.outcome = ''; }], [0, (_, data) => { data.outcome = null; }]
  ]) {
    variant = mutate;
    let released = 0;
    await assert.rejects(f.dispatcher.dispatch({ toolName: 'propose', args: { kind: 'working', payload: {} },
      context, beforeHandler: async () => {}, onNotStarted: () => { released++; } }),
      error => !JSON.stringify(error).includes(context.workloadToken));
    assert.equal(released, expected, String(variant));
  }
});

for (const outcome of ['DENY', 'HUMAN_APPROVAL', 'NOT_STARTED', 'unknown']) {
  test('mounted guard settlement for ' + outcome, async t => {
    const { GovernedRuntime, KognitaGatewayClient, InMemoryCheckpointStore } = await import('../src/index.js');
    const history = [];
    const f = await fixture(t, { timeoutMs: 3000, delegationId: 'grant', allowWrites: true,
      tool: 'propose', args: { kind: 'working', payload: {} }, mcp(req, res, body) {
        history.push('proxy');
        const cancelled = outcome === 'NOT_STARTED';
        res.statusCode = cancelled ? 502 : outcome === 'unknown' ? 503 : 403;
        const data = cancelled ? { ...refs, writeNotStarted: true } :
          { ...refs, outcome, approvalId: 'a', expiresAt: '2099-01-01T00:00:00Z' };
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: cancelled ? -32002 : -32003, data } }));
      } });
    const runtime = new GovernedRuntime({
      manifest: { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 },
      gateway: new KognitaGatewayClient({ gatewayUrl: f.url, delegationId: f.config.delegationId }), dispatcher: f.dispatcher,
      checkpointStore: new InMemoryCheckpointStore()
    });
    const guard = async () => history.push('spent');
    guard.reserveMounted = async () => history.push('reserved');
    guard.releaseMounted = async () => history.push('released');
    runtime.toolGuards = new Map([[context.runId, guard]]);
    const result = runtime.run({ model: 'm', messages: [], ...context });
    if (outcome === 'HUMAN_APPROVAL') assert.equal((await result).status, 'suspended');
    else await assert.rejects(result);
    assert.deepEqual(history, ['reserved', 'proxy', outcome === 'unknown' ? 'spent' : 'released']);
  });
}

test('mounted delegation cannot be mixed with a different or standalone model', async t => {
  const { GovernedRuntime, KognitaGatewayClient } = await import('../src/index.js');
  const f = await fixture(t, { delegationId: 'grant' });
  for (const delegationId of [undefined, 'other']) {
    assert.throws(() => new GovernedRuntime({
      manifest: { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 },
      gateway: new KognitaGatewayClient({ gatewayUrl: f.url, delegationId }), dispatcher: f.dispatcher
    }), /delegation must match/);
  }
  assert.equal(f.requests.length, 0);
});

test('only an explicit credential refusal releases a denied claim', async t => {
  let flag;
  const f = await fixture(t, { timeoutMs: 3000, delegationId: 'grant', allowWrites: true, mcp(req, res, body) {
    res.statusCode = 403;
    const data = { ...refs, outcome: 'DENY', credentialRejected: flag };
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32003, data } }));
  } });
  for (flag of [undefined, false, 'true', true]) {
    let released = 0;
    await assert.rejects(f.dispatcher.dispatch({toolName: 'propose', args: {kind:'working',payload:{}},
      context, beforeHandler: async () => {}, onNotStarted: () => released++ }));
    assert.equal(released, Number(flag === true));
  }
});

test('an unbound hold for a mutating call is never propagated as a retryable write refusal', async t => {
  // A reply with a mismatched JSON-RPC id is for another request, so it cannot prove this
  // request's own write is on hold. Propagating it would let a retry resend the write.
  const f = await fixture(t, { delegationId: 'grant', allowWrites: true, mcp(req, res, body) {
    const data = { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'ticket', expiresAt: '2099-01-01T00:00:00Z' };
    res.statusCode = 403;
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 'another-request-id', error: { code: -32003, message: 'HUMAN_APPROVAL', data } }));
  } });
  await assert.rejects(f.client.call('propose', { kind: 'working', payload: {} }, context), /Reconcile before retrying/);
});

test('a delegation approval does not reopen after its mounted write may have been sent', async t => {
  const { GovernedRuntime, KognitaGatewayClient, InMemoryCheckpointStore } = await import('../src/index.js');
  const { DelegationRunner } = await import('../src/delegation.js');
  let proposals = 0;
  const f = await fixture(t, { delegationId: 'grant', allowWrites: true, outcome: 'HUMAN_APPROVAL',
    tool: 'propose', args: { kind: 'working', payload: {} }, mcp(req, res, body) {
      proposals++;
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [],
        _meta: { governance: { ...refs, outcome: 'ALLOW' } } } }));
    } });
  const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
  const store = new InMemoryCheckpointStore();
  const approvalAdapter = { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) };
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 6 },
    gateway: new KognitaGatewayClient({ gatewayUrl: f.url, delegationId: f.config.delegationId }), dispatcher: f.dispatcher,
    checkpointStore: store, approvalAdapter });
  const runner = new DelegationRunner({ dispatcher: f.dispatcher, runtime });
  const parentContext = { runId: 'parent-run', sessionId: 's', agentId: 'parent', purpose: 'research', subject: 's',
    principalId: 'alice', useCase: 'case', profileHash: profile.profileHash, scopes: [], entitlements: [], permissions: [],
    decisionId: 'd', evidenceId: 'e', workloadToken: 'parent-token' };
  const handle = runtime.registerRun({ context: parentContext, allowedTools: ['propose'], sandboxProfile: profile, maxSteps: 6, steps: 0 });
  const childSpec = { agentId: 'child', maxSteps: 3, messages: [], model: 'm', purpose: 'research', subject: 's',
    principalId: 'alice', useCase: 'case', allowedTools: ['propose'], scopes: [], entitlements: [], permissions: [],
    sandboxProfile: profile, profileHash: profile.profileHash };
  const child = await runner.delegate({ parentHandle: handle, child: childSpec, workloadToken: 'parent-token', childWorkloadToken: 'child-token' });
  assert.equal(child.status, 'suspended');
  // One injected failure of the checkpoint write that closes the approval after the write was sent.
  const markResumed = store.markResumed.bind(store); let failOnce = true;
  store.markResumed = async (...args) => { if (failOnce) { failOnce = false; throw new Error('disk full'); } return markResumed(...args); };
  const resume = () => runner.resumeDelegation({ checkpointId: child.checkpointId, approvalId: 'approval', approval: 'proof',
    workloadToken: 'parent-token', childWorkloadToken: 'child-token' });
  await assert.rejects(resume(), /disk full/);
  assert.equal(proposals, 1, 'the mounted write was sent exactly once');
  assert.equal((await store.get(child.checkpointId)).status, 'resumed', 'the retried close must not leave the approval reopened');
  await assert.rejects(resume(), /not pending/);
  assert.equal(proposals, 1, 'a second resume must not resend the write');
});
