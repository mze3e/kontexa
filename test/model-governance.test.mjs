import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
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
  for (const [approvalId, outcome] of [['0','HUMAN_APPROVAL'], ['01','HUMAN_APPROVAL'], [3,'HUMAN_APPROVAL'],
      ['12','DENY'], ['12','HUMAN_APPROVAL']]) {
    packet = { outcome, governance: { outcome:'HUMAN_APPROVAL', approvalId, decisionId:'2', evidenceId:'3', citations:['policy'], expiresAt:new Date(Date.now()+60000).toISOString() }};
    await assert.rejects(client.complete({model:'m',messages:[]}, {
      agentId:'agent',principalId:'alice',purpose:'research',workloadToken:'token',runId:'run'
    }), err => (err instanceof ModelHold) === (approvalId === '12' && outcome === 'HUMAN_APPROVAL'));
  }
});
