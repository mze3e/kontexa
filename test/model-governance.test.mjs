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
