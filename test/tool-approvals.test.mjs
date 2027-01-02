import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { DelegationRunner, FileCheckpointStore, GovernedRuntime, KognitaGatewayClient, KognitaMcpDispatcher, RoutineRegistry, RoutineRunner } from '../src/index.js';

const later = () => new Date(Date.now() + 60000).toISOString();
const refs = { decisionId: '7', evidenceId: '8', citations: ['TOOL-HOLD'] };
const hold = (id, changes = {}, data = {}, error = {}) => [403, { jsonrpc: '2.0', id, error: {
  code: -32003, message: 'HUMAN_APPROVAL', data: { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: '12', expiresAt: later(), ...data }, ...error }, ...changes }];
const allow = id => [200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'note' }],
  _meta: { governance: { ...refs, decisionId: '9', outcome: 'ALLOW' } } } }];
const deny = id => [403, { jsonrpc: '2.0', id, error: { code: -32003, message: 'DENY', data: { ...refs, outcome: 'DENY' } } }];

// A gateway that asks for one tool call and then answers, and an MCP proxy that replies from a script.
async function start(t, replies) {
  const calls = []; let turns = 0;
  const server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    if (req.url === '/mcp') {
      calls.push({ headers: req.headers, params: body.params });
      const reply = replies.shift();
      if (!reply) return res.destroy();
      const [status, data] = reply(body.id);
      return res.writeHead(status).end(JSON.stringify(data));
    }
    const message = turns++ ? { role: 'assistant', content: 'done' } : { role: 'assistant', content: null,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_note', arguments: '{"client_id":"123"}' } }] };
    res.writeHead(200, { 'x-kognita-governance': 'required' }).end(JSON.stringify({ choices: [{ message }], governance: { ...refs, outcome: 'ALLOW' } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const real = { readdirSync: fs.readdirSync, networkInterfaces: os.networkInterfaces };
  fs.readdirSync = (name, ...rest) => name === '/sys/class/net' ? ['lo'] : real.readdirSync(name, ...rest);
  os.networkInterfaces = () => ({ lo: [{ address: '127.0.0.1', internal: true }] });
  const secret = /(?:TOKEN|KEY|CREDENTIALS|KOGNITA_MCP_.+)$/i; const saved = {};
  for (const name of Object.keys(process.env)) if (secret.test(name)) { saved[name] = process.env[name]; delete process.env[name]; }
  syncBuiltinESMExports();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'hold-'));
  t.after(() => { Object.assign(fs, { readdirSync: real.readdirSync }); Object.assign(os, { networkInterfaces: real.networkInterfaces });
    Object.assign(process.env, saved); syncBuiltinESMExports(); server.closeAllConnections(); server.close(); fs.rmSync(folder, { recursive: true, force: true }); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const dispatcher = tools => new KognitaMcpDispatcher({ proxyUrl: url + '/mcp', delegationId: 'd', tools });
  // Each runtime is new, as after a restart. Only the checkpoint file is shared.
  const runtime = (tools = ['read_note']) => new GovernedRuntime({ gateway: new KognitaGatewayClient({ gatewayUrl: url, delegationId: 'd' }), dispatcher: dispatcher(tools),
    checkpointStore: new FileCheckpointStore(path.join(folder, 'c.json')), manifest: { agentId: 'a', useCase: 'p', authorityLevel: 'Act with approval', stepCap: 3 } });
  const run = () => runtime().run({ model: 'm', messages: [{ role: 'user', content: 'hi' }], runId: 'r1', principalId: 'alice', purpose: 'p', workloadToken: 'first' });
  const resume = id => runtime().resumeFromCheckpoint(id, null, { workloadToken: 'fresh' });
  return { calls, run, resume, dispatcher, folder, runtime };
}

test('a held tool call resumes after a restart with the exact call and fresh credentials', { skip: process.platform !== 'linux' }, async t => {
  const { calls, run, resume, folder } = await start(t, [hold, hold, allow]);
  const first = await run();
  assert.equal(first.status, 'suspended');
  assert.equal(first.checkpoint.pending.approvalId, '12');
  assert.equal(calls.length, 1);
  // Still pending: a new checkpoint replaces the first one.
  const second = await resume(first.checkpoint.checkpointId);
  assert.equal(second.status, 'suspended');
  await assert.rejects(resume(first.checkpoint.checkpointId), /not pending/);
  const done = await resume(second.checkpoint.checkpointId);
  assert.equal(done.message.content, 'done');
  assert.deepEqual(calls.map(call => call.params), Array(3).fill({ name: 'read_note', arguments: { client_id: '123' } }));
  assert.deepEqual(calls.map(call => call.headers.agent_credential), ['first', 'fresh', 'fresh']);
  await assert.rejects(resume(second.checkpoint.checkpointId), /not pending/);
  assert.equal(calls.length, 3);
  assert.ok(!fs.readFileSync(path.join(folder, 'c.json'), 'utf8').includes('fresh'));
});

test('a refused or lost retry is never sent again', { skip: process.platform !== 'linux' }, async t => {
  for (const reply of [deny, undefined]) await t.test(reply ? 'refused' : 'lost', async t => {
    const { calls, run, resume } = await start(t, [hold, reply].filter(Boolean));
    const { checkpoint } = await run();
    await assert.rejects(resume(checkpoint.checkpointId), /withheld or uncertain/);
    await assert.rejects(resume(checkpoint.checkpointId), /not pending/);
    assert.equal(calls.length, 2);
  });
});

test('only a complete hold suspends', async t => {
  const wrong = [
    id => [200, hold(id)[1]], id => [502, hold(id)[1]], () => hold('other'), id => hold(id, { jsonrpc: '1.0' }), id => hold(id, { result: {} }),
    id => hold(id, {}, {}, { code: -32002 }), id => hold(id, {}, {}, { message: 'DENY' }), id => hold(id, {}, { outcome: 'DENY' }),
    ...['', '0', 'x', 12, undefined].map(approvalId => id => hold(id, {}, { approvalId })),
    ...['soon', undefined, 5].map(expiresAt => id => hold(id, {}, { expiresAt })),
    id => hold(id, {}, { decisionId: '' }), id => hold(id, {}, { evidenceId: undefined }), id => hold(id, {}, { citations: [] }),
    id => [403, { jsonrpc: '2.0', id, error: null }],
    // A complete hold envelope whose own outcomes array states a stricter outcome must not suspend.
    id => hold(id, {}, { outcomes: ['DENY'] }), id => hold(id, {}, { outcomes: ['HUMAN_APPROVAL', 'ESCALATE'] })
  ];
  const { dispatcher } = await start(t, [...wrong, hold]);
  const context = { runId: 'r', agentId: 'a', principalId: 'alice', purpose: 'p', workloadToken: 'w' };
  const decisions = [];
  const call = () => dispatcher(['read_note']).dispatch({ toolName: 'read_note', args: {}, context, onDecision: refs => decisions.push(refs.outcome) });
  for (const reply of wrong) await assert.rejects(call(), /withheld or uncertain/, String(reply));
  assert.deepEqual(decisions, []);
  assert.equal((await call()).status, 'suspended');
  assert.deepEqual(decisions, ['HUMAN_APPROVAL']);
});

test('outcome precedence is enforced before an MCP reply is released', async t => {
  const allowWithHiddenDeny = id => [200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'note' }],
    _meta: { governance: { ...refs, outcome: 'ALLOW', outcomes: ['DENY'] } } } }];
  const { dispatcher } = await start(t, [allowWithHiddenDeny]);
  const context = { runId: 'r', agentId: 'a', principalId: 'alice', purpose: 'p', workloadToken: 'w' };
  await assert.rejects(dispatcher(['read_note']).dispatch({ toolName: 'read_note', args: {}, context }), /withheld or uncertain/);
});

test('a routine or child agent is refused before anything is sent to the proxy', { skip: process.platform !== 'linux' }, async t => {
  const { runtime } = await start(t, []); const connected = runtime();
  const refused = /cannot run through the Kognita proxy/;
  assert.throws(() => new RoutineRunner({ registry: new RoutineRegistry(), dispatcher: connected.dispatcher, runtime: connected }), refused);
  assert.throws(() => new DelegationRunner({ dispatcher: connected.dispatcher, runtime: connected }), refused);
});
