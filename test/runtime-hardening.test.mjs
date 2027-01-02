import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as k from '../src/index.js';

const refs = { decisionId: 'd', evidenceId: 'e', citations: ['R1'] };
async function proxy(t, { outcome = () => 'ALLOW', replies = [] } = {}) {
  const seen = []; const models = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {}; res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/chat/completions')) {
      models.push(body); const message = replies.shift() ?? { role: 'assistant', content: 'done' };
      return res.end(JSON.stringify({ choices: [{ message }], governance: refs }));
    }
    seen.push({ url: req.url, body, headers: req.headers });
    const stated = outcome(body);
    if (stated === 500) { res.statusCode = 500; return res.end('{}'); }
    res.end(JSON.stringify({ outcome: stated, governance: refs, ...(stated === 'HUMAN_APPROVAL' ? { approvalId: 'a1' } : {}), ...(body.approval ? { approval: { ...body.approval, approved: true, approver: 'Dana', runId: body.runId, agentId: body.agentId, toolName: body.toolName, argumentsHash: body.argumentsHash } } : {}) }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, seen, models };
}
const call = (name, args = {}) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const manifest = { agentId: 'a', useCase: 'u', authorityLevel: 'Draft', stepCap: 4 };
const chain = error => { const out = []; for (let at = error; at; at = at.cause) out.push(String(at.message), String(at.stack)); return out.join('\n'); };
function runtimeFor(p, tools, extra = {}) {
  const dispatcher = new k.GovernedToolDispatcher({ proxyUrl: p.url });
  for (const [name, handler] of Object.entries(tools)) dispatcher.register(name, handler);
  return { dispatcher, runtime: new k.GovernedRuntime({ manifest, gateway: new k.KognitaGatewayClient({ gatewayUrl: p.url }), dispatcher, ...extra }) };
}

test('a refused credential never appears in an error, and nothing is sent', async t => {
  const p = await proxy(t); const context = { runId: 'r', agentId: 'a', useCase: 'u', purpose: 'u', principalId: 'p' };
  for (const workloadToken of ['tok-secret\n1', 'tok-secret-\u540d', 'tok-secret 1', 'tok-secret\u0000']) {
    const { dispatcher } = runtimeFor(p, { read: () => 1 });
    const mcp = new k.KognitaMcpDispatcher({ proxyUrl: `${p.url}/mcp`, delegationId: 'g', tools: ['read'] });
    const gateway = new k.KognitaGatewayClient({ gatewayUrl: p.url });
    for (const attempt of [() => dispatcher.dispatch({ toolName: 'read', args: {}, context: { ...context, workloadToken } }), () => mcp.dispatch({ toolName: 'read', args: {}, context: { ...context, workloadToken } }), () => gateway.complete({ model: 'm', messages: [] }, { ...context, workloadToken })])
      await assert.rejects(attempt(), error => { assert.doesNotMatch(chain(error), /tok-secret/); return true; });
  }
  assert.deepEqual([p.seen, p.models], [[], []]);
});

test('an identity that a header would change or refuse is stopped with its name', async t => {
  const p = await proxy(t); const { dispatcher } = runtimeFor(p, { read: () => 1 });
  for (const agentId of ['\u540d', 'a\u202eb', 'a\u0000', ' a', 'a ', 'a\tb'])
    await assert.rejects(dispatcher.dispatch({ toolName: 'read', args: {}, context: { runId: 'r', agentId } }), error => /Invalid agentId/.test(chain(error)));
  assert.equal(p.seen.length, 0);
  await dispatcher.dispatch({ toolName: 'read', args: {}, context: { runId: 'r', agentId: 'Ren\u00e9', scopes: ['\u540d'] } });
  assert.equal(p.seen[0].headers['x-kognita-agent-id'], 'Ren\u00e9');
  assert.deepEqual(JSON.parse(p.seen[0].headers['x-kognita-scopes']), ['\u540d']);
});

test('an approval card shows direction marks and invisible characters', async t => {
  const p = await proxy(t, { outcome: body => body.toolName === 'file_write' ? 'HUMAN_APPROVAL' : 'ALLOW', replies: [call('file_write', { path: 'invoice\u202etxt.exe', content: 'pay\u200b \u2066all\u2069\nnext', 'na\u200bme': 'x' })] });
  const store = new k.InMemoryCheckpointStore(); const { runtime } = runtimeFor(p, { file_write: () => 1 }, { checkpointStore: store });
  const { checkpoint } = await runtime.run({ model: 'm', messages: [] });
  const shown = k.ApprovalCard(await store.get(checkpoint.checkpointId)); const text = JSON.stringify(shown);
  assert.doesNotMatch(text, /[\u200b\u202a-\u202e\u2066-\u2069]/);
  assert.match(text, /invoice\\\\u202etxt\.exe/); assert.match(text, /pay\\\\u200b \\\\u2066all\\\\u2069\\nnext/);
  // The call that runs keeps the original characters, and the approval is bound to them.
  assert.equal((await store.get(checkpoint.checkpointId)).toolArgs.path, 'invoice\u202etxt.exe');
});

test('with Kognita and no checkpoint store, one approval runs a tool once', async t => {
  let fail = true; let ran = 0;
  const p = await proxy(t, { outcome: body => !body.approval ? 'HUMAN_APPROVAL' : fail ? 500 : 'ALLOW', replies: [call('send')] });
  const { runtime } = runtimeFor(p, { send: () => { ran += 1; throw new Error('sent, then failed'); } });
  const { checkpoint } = await runtime.run({ model: 'm', messages: [] });
  const approval = { approvalId: 'a1', decisionId: 'd', evidenceId: 'e' };
  await assert.rejects(runtime.resume(checkpoint, approval)); assert.equal(ran, 0);
  fail = false;
  await runtime.resume(checkpoint, approval); assert.equal(ran, 1);
  await assert.rejects(runtime.resume(checkpoint, approval), /already used/);
  await assert.rejects(runtime.resume(structuredClone(checkpoint), approval), /already used/); assert.equal(ran, 1);
});

test('a handler that already ran keeps its approval marked used even if the result cannot be serialized', async t => {
  let ran = 0;
  const p = await proxy(t, { outcome: body => !body.approval ? 'HUMAN_APPROVAL' : 'ALLOW', replies: [call('send')] });
  const circular = {}; circular.self = circular;
  const { runtime } = runtimeFor(p, { send: () => { ran += 1; return circular; } });
  const { checkpoint } = await runtime.run({ model: 'm', messages: [] });
  const approval = { approvalId: 'a1', decisionId: 'd', evidenceId: 'e' };
  // The handler ran and returned before the checkpoint-store-less resume failed to serialize the result.
  await assert.rejects(runtime.resume(checkpoint, approval));
  assert.equal(ran, 1);
  await assert.rejects(runtime.resume(structuredClone(checkpoint), approval), /already used/);
  assert.equal(ran, 1, 'the handler that already ran must not run again');
});

test('a run keeps its result when a listener closes the stream after a tool ran', async t => {
  const p = await proxy(t, { replies: [call('send')] }); const events = new k.EventStream(); let ran = 0;
  const { runtime } = runtimeFor(p, { send: () => { ran += 1; events.close(); return 'ok'; } }, { events });
  assert.equal((await runtime.run({ model: 'm', messages: [] })).status, 'finished'); assert.equal(ran, 1);
  await assert.rejects(runtime.run({ model: 'm', messages: [] }), /stream closed/); assert.equal(p.models.length, 2);
});

test('a lock left by a crashed process with the same number is recovered, and a live one is not', { skip: process.platform !== 'linux' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kontexa-lock-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'c.json'); const lock = `${path}.lock`; const store = new k.FileCheckpointStore(path, { staleLockMs: 50 });
  let live; const probe = new k.FileCheckpointStore(path); await probe.locked(async () => { live = JSON.parse(await readFile(`${lock}/owner.json`, 'utf8')); });
  assert.equal(live.pid, process.pid); assert.ok(live.started);
  const leave = async owner => { await mkdir(lock); await writeFile(`${lock}/owner.json`, JSON.stringify(owner)); const old = new Date(Date.now() - 60000); await utimes(lock, old, old); };
  await leave({ ...live, nonce: 'crashed', started: `${live.started}0` });
  await store.save({ checkpointId: 'x', status: 'pending', expiresAt: null }); assert.equal((await store.get('x')).checkpointId, 'x');
  await leave({ ...live, nonce: 'live' });
  await assert.rejects(store.get('x'), /lock unavailable/);
});

test('an unreadable /proc/<pid>/stat does not make a live lock owner look dead', { skip: process.platform !== 'linux' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kontexa-lock-unreadable-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'c.json'); const lock = `${path}.lock`; const store = new k.FileCheckpointStore(path, { staleLockMs: 50 });
  let live; const probe = new k.FileCheckpointStore(path); await probe.locked(async () => { live = JSON.parse(await readFile(`${lock}/owner.json`, 'utf8')); });
  assert.equal(live.pid, process.pid); assert.ok(live.started);
  const leave = async owner => { await mkdir(lock); await writeFile(`${lock}/owner.json`, JSON.stringify(owner)); const old = new Date(Date.now() - 60000); await utimes(lock, old, old); };
  // A still-live owner (this very process), but the checker cannot read its /proc/<pid>/stat,
  // for example on a hidepid mount or when the checker runs as another user.
  await leave({ ...live, nonce: 'live-unreadable' });
  const real = fs.promises.readFile;
  fs.promises.readFile = (file, ...rest) => /\/proc\/\d+\/stat$/.test(String(file))
    ? Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' })) : real(file, ...rest);
  syncBuiltinESMExports();
  t.after(() => { fs.promises.readFile = real; syncBuiltinESMExports(); });
  await assert.rejects(store.get('x'), /lock unavailable/);
});

test('a routine is approved with its exact tools, and the model is offered only those', async t => {
  const tool = name => ({ type: 'function', function: { name, parameters: { type: 'object' } } });
  const base = { routineId: 'r', purpose: 'u', subject: 's', agentId: 'a', useCase: 'u', model: 'm', messages: [], maxSteps: 3, profileHash: 'h', trigger: { type: 'event', eventName: 'E', schema: {} } };
  const fire = async routine => {
    const p = await proxy(t, { replies: [call('pay')] }); let paid = 0;
    const { dispatcher, runtime } = runtimeFor(p, { read: () => 1, pay: () => { paid += 1; } });
    const registry = new k.RoutineRegistry(); registry.register(routine);
    const result = await new k.RoutineRunner({ registry, dispatcher, runtime }).fire({ routineId: 'r', triggerId: 't1', eventName: 'E', payload: {}, workloadToken: 'w' });
    return { result, paid, trigger: p.seen[0].body, offered: p.models[0]?.tools };
  };
  const bare = await fire(base); const bound = await fire({ ...base, tools: [tool('read')], allowedTools: ['read'] });
  assert.equal(bare.trigger.arguments.allowedTools, undefined);
  assert.deepEqual(bound.trigger.arguments.allowedTools, ['read']); assert.deepEqual(bound.trigger.arguments.tools, [tool('read')]);
  assert.notEqual(bound.trigger.arguments.routineHash, bare.trigger.arguments.routineHash);
  assert.deepEqual(bound.offered, [tool('read')]); assert.equal(bound.paid, 0); assert.equal(bound.result.status, 'failed');
  const registry = new k.RoutineRegistry();
  for (const bad of [{ tools: 'read' }, { tools: [{ function: { name: 'read' } }] }, { tools: [tool('read'), tool('read')] }, { allowedTools: 'read' }, { tools: [tool('pay')], allowedTools: ['read'] }])
    assert.throws(() => registry.register({ ...base, ...bad }));
});
