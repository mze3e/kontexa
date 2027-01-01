import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { KognitaMcpDispatcher, KognitaGatewayClient, GovernedRuntime } from '../src/index.js';

test('MCP tools reject local registration, mismatched identity and untrusted responses', async t => {
  let count = 0;
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const { id } = JSON.parse(text);
    const governance = { outcome: 'ALLOW', decisionId: '1', evidenceId: '2', citations: ['rule'] };
    const data = { jsonrpc:'2.0', id, result:{ _meta:{ governance } } };
    if (++count === 1) data.id = 'other';
    if (count === 2) delete governance.evidenceId;
    if (count === 3) governance.outcome = 'DENY';
    if (count === 4) data.error = {};
    res.end(JSON.stringify(data));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const config = {proxyUrl:url+'/mcp', delegationId:'grant', tools:['read_note']};
  const dispatcher = new KognitaMcpDispatcher(config);
  assert.throws(() => dispatcher.register('local', () => 'bad'));
  assert.throws(() => new KognitaMcpDispatcher({...config,proxyUrl:'http://example.com/mcp'}));
  const manifest = { agentId:'agent', useCase:'research', authorityLevel:'Act with approval', stepCap:2 };
  const gateway = new KognitaGatewayClient({gatewayUrl:url, delegationId:'wrong'});
  assert.throws(() => new GovernedRuntime({manifest, gateway, dispatcher}), /delegation/);
  const context = { runId:'run', agentId:'agent', principalId:'alice', purpose:'research', workloadToken:'temporary' };
  const call = () => dispatcher.dispatch({toolName:'read_note', args:{}, context});
  for (let i = 0; i < 4; i++) await assert.rejects(call());
  assert.equal((await call()).decisionId,'1');
});

test('connected checks reject a standing key without displaying it or calling a provider', async () => {
  const { checkIsolation } = await import('../src/connected-preflight.js');
  const key = 'KOGNITA_MCP_TEST_CREDENTIAL';
  const saved = process.env[key];
  try {
    process.env[key] = 'fixture-value';
    assert.throws(() => checkIsolation('http://127.0.0.1'), error =>
      /credentials/.test(error.message) && !error.message.includes(process.env[key]));
  } finally {
    if (saved === undefined) delete process.env[key]; else process.env[key] = saved;
  }
  assert.throws(() => checkIsolation('https://example.com'), /loopback/);
  assert.throws(() => checkIsolation('http://user@127.0.0.1'), /loopback relay/);
  assert.throws(() => checkIsolation('http://:pw@127.0.0.1'), /loopback relay/);
  assert.throws(() => checkIsolation('ftp://127.0.0.1'), /loopback relay/);
});

test('additional provider credentials are refused without exposing their values', async () => {
  const { checkCredentials } = await import('../src/connected-preflight.js');
  for (const name of ['HF_TOKEN', 'AZURE_OPENAI_KEY', 'AWS_SESSION_TOKEN', 'PERPLEXITY_API_KEY', 'VERTEX_API_KEY']) {
    const previous = process.env[name];
    try {
      process.env[name] = 'fixture-token';
      assert.throws(checkCredentials, /Remove provider and tool-host credentials/);
    } finally {
      if (previous === undefined) delete process.env[name]; else process.env[name] = previous;
    }
  }
});
