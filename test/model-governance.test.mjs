import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { KognitaGatewayClient } from '../src/index.js';

test('delegated completions require gateway acknowledgement and an evidenced allow', async t => {
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    assert.equal(req.headers.agent_name, 'agent');
    assert.equal(req.headers.principal, 'alice');
    assert.equal(req.headers.delegation_id, 'bound');
    assert.equal(req.headers.run_id, 'run');
    assert.equal(req.headers.agent_credential, 'short-lived');
    assert.equal(req.headers.purpose, 'research');
    assert.equal(req.headers['x-kognita-workload-token'], undefined);
    if (calls !== 1) res.setHeader('x-kognita-governance', 'required');
    const governance = { outcome: calls === 2 ? 'DENY' : 'ALLOW', decisionId: '1',
      evidenceId: calls === 3 ? undefined : '2', citations: ['rule'] };
    res.end(JSON.stringify({ governance, choices: [{ message: { content: 'answer' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const client = new KognitaGatewayClient({ gatewayUrl: 'http://127.0.0.1:' + server.address().port, delegationId: 'bound' });
  const context = { agentId: 'agent', principalId: 'alice', purpose: 'research', runId: 'run',
    workloadToken: 'short-lived', delegationId: 'untrusted' };
  const body = { model: 'fixture', messages: [] };
  await assert.rejects(client.complete(body, { ...context, runId: undefined }));
  assert.equal(calls, 0);
  for (let i = 0; i < 3; i++) await assert.rejects(client.complete(body, context));
  assert.equal((await client.complete(body, context)).governance.decisionId, '1');
});

test('delegated runs require an authenticated reply and a server ID', async t => {
  assert.throws(() => new KognitaGatewayClient({ gatewayUrl: 'http://example.org', delegationId: 'd' }));
  let calls = 0;
  const server = createServer((req, res) => {
    assert.equal(req.url, '/v1/runs');
    assert.equal(req.headers.run_id, undefined);
    assert.equal(req.headers.delegation_id, 'd');
    if (++calls > 1) res.setHeader('x-kognita-governance', 'required');
    res.end(JSON.stringify({ runId: calls === 2 ? 'bad' : 'f03d2550-58ba-50ff-ab2b-575c872e501b' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const client = new KognitaGatewayClient({ gatewayUrl: 'http://127.0.0.1:' + server.address().port, delegationId: 'd' });
  const context = { agentId: 'agent', principalId: 'alice', purpose: 'research', workloadToken: 'temporary' };
  await assert.rejects(client.openRun({ ...context, runId: 'mine' }));
  await assert.rejects(client.openRun(context));
  await assert.rejects(client.openRun(context));
  assert.equal(await client.openRun(context), 'f03d2550-58ba-50ff-ab2b-575c872e501b');
});

test('a held model step retries through the gateway without a tool dispatch or new step', async t => {
  const { GovernedRuntime, GovernedToolDispatcher, InMemoryCheckpointStore } = await import('../src/index.js');
  let calls = 0;
  const server = createServer((req, res) => {
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.run_id, 'run');
    if (calls > 0) assert.equal(Object.values(store.items).filter(item => item.status === 'resuming').length, 1);
    const held = ++calls < 3;
    const outcome = held ? 'HUMAN_APPROVAL' : 'ALLOW';
    res.setHeader('x-kognita-governance', 'required');
    res.statusCode = held ? 403 : 200;
    res.end(JSON.stringify({ outcome, governance: { outcome, approvalId: '12', decisionId: '2',
      evidenceId: '3', citations: ['rule'], expiresAt: new Date(Date.now()+60000).toISOString() },
      choices: [{ message: { role: 'assistant', content: 'released' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const store = new InMemoryCheckpointStore();
  const runtime = new GovernedRuntime({ checkpointStore: store,
    manifest: { agentId: 'agent', useCase: 'research', authorityLevel: 'Act with approval', stepCap: 1 },
    gateway: new KognitaGatewayClient({ gatewayUrl: url, delegationId: 'd' }),
    dispatcher: new GovernedToolDispatcher({ proxyUrl: url }) });
  const options = { workloadToken: 'temporary-identity' };
  const result = await runtime.run({ model: 'fixture', messages: [], principalId: 'alice',
    purpose: 'research', runId: 'run', ...options });
  assert.equal(result.status, 'suspended');
  const id = result.checkpoint.checkpointId;
  assert.ok(!JSON.stringify(await store.get(id)).includes(options.workloadToken));
  await assert.rejects(runtime.resumeFromCheckpoint(id, 'proof'));
  const original = store.items[id].resumePayload.state.model;
  store.items[id].resumePayload.state.model = 'changed';
  await assert.rejects(runtime.resumeFromCheckpoint(id, 'proof', options), /Invalid model checkpoint/);
  assert.equal(calls, 1);
  store.items[id].resumePayload.state.model = original;
  const retry = await runtime.resumeFromCheckpoint(id, 'proof', options);
  assert.equal(retry.status, 'suspended');
  await assert.rejects(runtime.resumeFromCheckpoint(id, 'proof', options));
  const done = await runtime.resumeFromCheckpoint(retry.checkpoint.checkpointId, 'proof', options);
  assert.equal(done.message.content, 'released');
  assert.equal(calls, 3);
});

test('malformed approvals and conflicting outcomes never create a hold', async t => {
  const { ModelHold } = await import('../src/gateway.js');
  let packet;
  const server = createServer((req, res) => {
    res.setHeader('x-kognita-governance','required');
    res.writeHead(403);
    res.end(JSON.stringify(packet));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const client = new KognitaGatewayClient({ gatewayUrl:'http://127.0.0.1:' + server.address().port, delegationId:'grant' });
  for (const [approvalId, outcome, outcomes] of [['0','HUMAN_APPROVAL'], ['01','HUMAN_APPROVAL'], [3,'HUMAN_APPROVAL'],
      ['12','DENY'], ['12','HUMAN_APPROVAL'],
      // A complete hold whose own outcomes state a stricter outcome must not be released as a hold.
      ['12','HUMAN_APPROVAL',['DENY']], ['12','HUMAN_APPROVAL',['HUMAN_APPROVAL','ESCALATE']]]) {
    packet = { outcome, governance: { outcome:'HUMAN_APPROVAL', approvalId, decisionId:'2', evidenceId:'3', citations:['policy'],
      expiresAt:new Date(Date.now()+60000).toISOString(), ...(outcomes ? { outcomes } : {}) }};
    await assert.rejects(client.complete({model:'m',messages:[]}, {
      agentId:'agent',principalId:'alice',purpose:'research',workloadToken:'token',runId:'run'
    }), err => (err instanceof ModelHold) === (approvalId === '12' && outcome === 'HUMAN_APPROVAL' && !outcomes));
  }
});

test('a held model call activates its handle only once the retry itself returns ALLOW under the MCP dispatcher',
    { skip: process.platform !== 'linux' }, async t => {
  const { GovernedRuntime, KognitaMcpDispatcher, InMemoryCheckpointStore } = await import('../src/index.js');
  let chats = 0;
  const later = new Date(Date.now() + 60000).toISOString();
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    res.setHeader('content-type', 'application/json');
    if (req.url === '/mcp') {
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'note' }],
        _meta: { governance: { decisionId: 'rd', evidenceId: 're', citations: ['note'], outcome: 'ALLOW' } } } }));
    }
    chats++;
    res.setHeader('x-kognita-governance', 'required');
    if (chats === 2) {
      // The retry itself is released with ALLOW, and the model then asks for an ordinary mounted read.
      res.statusCode = 200;
      return res.end(JSON.stringify({ outcome: 'ALLOW', governance: { outcome: 'ALLOW', decisionId: 'd2', evidenceId: 'e2', citations: ['rule'] },
        choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_note', arguments: '{}' } }] } }] }));
    }
    // The first call, and the one after the tool ran, are both held so their checkpoints can be inspected.
    res.statusCode = 403;
    return res.end(JSON.stringify({ outcome: 'HUMAN_APPROVAL', governance: { outcome: 'HUMAN_APPROVAL', approvalId: String(chats),
      decisionId: `d${chats}`, evidenceId: `e${chats}`, citations: ['rule'], expiresAt: later } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  // Present a loopback-only network namespace to checkIsolation without needing root.
  const realReaddir = fs.readdirSync; const realInterfaces = os.networkInterfaces;
  fs.readdirSync = (path, ...rest) => path === '/sys/class/net' ? ['lo'] : realReaddir(path, ...rest);
  os.networkInterfaces = () => ({ lo: [{ address: '127.0.0.1', internal: true }] });
  syncBuiltinESMExports();
  t.after(() => { Object.assign(fs, { readdirSync: realReaddir }); Object.assign(os, { networkInterfaces: realInterfaces }); syncBuiltinESMExports(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const store = new InMemoryCheckpointStore();
  const runtime = new GovernedRuntime({ checkpointStore: store,
    manifest: { agentId: 'agent', useCase: 'research', authorityLevel: 'Act with approval', stepCap: 3 },
    gateway: new KognitaGatewayClient({ gatewayUrl: url, delegationId: 'd' }),
    dispatcher: new KognitaMcpDispatcher({ proxyUrl: `${url}/mcp`, delegationId: 'd', tools: ['read_note'] }) });
  const options = { workloadToken: 'temporary-identity' };
  const first = await runtime.run({ model: 'fixture', messages: [], principalId: 'alice', purpose: 'research', runId: 'run', ...options });
  assert.equal(first.status, 'suspended');
  // The released continuation must expose its handle: the third model call (after the tool ran)
  // must itself call handle.consumeStep(), so the next checkpoint's budget reflects two real steps.
  const second = await runtime.resumeFromCheckpoint(first.checkpoint.checkpointId, 'proof', options);
  assert.equal(second.status, 'suspended');
  assert.equal(second.checkpoint.state.steps, 2);
  assert.equal(second.checkpoint.state.remainingSteps, 1);
});
