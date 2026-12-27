import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as k from '../src/index.js';

const ENV = { PROVIDER_KEY: 'sk-local-1234567890', KOGNOS_TOKEN: 'kognos-token-123' };
const manifest = { agentId: 'agent', useCase: 'research', authorityLevel: 'Act with approval', stepCap: 6 };
const text = content => ({ choices: [{ message: { role: 'assistant', content } }] });
const calls = (...list) => ({ choices: [{ message: { role: 'assistant', content: null, tool_calls: list.map(([name, args], i) => ({ id: `c${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })) } }] });
async function serve(t, reply) {
  const seen = [];
  const server = createServer(async (req, res) => { let raw = ''; for await (const chunk of req) raw += chunk; const body = raw ? JSON.parse(raw) : undefined; seen.push({ url: req.url, headers: req.headers, body }); const [status, value] = await reply(body, seen.length, req); res.writeHead(status, { 'content-type': 'application/json' }); res.end(typeof value === 'string' ? value : JSON.stringify(value)); });
  await new Promise(done => server.listen(0, '127.0.0.1', done)); t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}
async function alone(t, replies, rules, extra = {}) {
  const model = await serve(t, (_body, n) => [200, replies[n - 1] ?? text('done')]);
  const dispatcher = new k.LocalToolDispatcher(rules); const events = [];
  const gateway = new k.LocalModelClient({ baseUrl: `${model.url}/v1`, apiKeyEnv: 'PROVIDER_KEY', env: ENV });
  const runtime = new k.GovernedRuntime({ manifest, gateway, dispatcher, hooks: { onEvent: event => events.push(event) }, ...extra });
  return { model, dispatcher, gateway, runtime, events };
}
const input = { messages: [{ role: 'user', content: 'hi' }], model: 'm', purpose: 'research' };
const person = { name: 'Dana' };

test('an agent runs with no Kognita, and no event claims evidence', async t => {
  const { model, dispatcher, runtime, events } = await alone(t, [calls(['read', { a: 1 }])], { alwaysDo: ['read'] });
  dispatcher.register('read', args => ({ got: args.a }));
  const result = await runtime.run(input);
  assert.equal(result.status, 'finished'); assert.equal(runtime.mode, 'local');
  assert.equal(model.seen[0].url, '/v1/chat/completions'); assert.equal(model.seen[0].headers.authorization, `Bearer ${ENV.PROVIDER_KEY}`);
  assert.deepEqual(Object.keys(model.seen[0].headers).filter(name => name.startsWith('x-kognita')), []);
  assert.equal(JSON.parse(model.seen[1].body.messages.at(-1).content).got, 1);
  assert(events.length > 4 && events.every(event => event.mode === 'local'));
  assert(!/evidence|citations|sk-local/i.test(JSON.stringify(events)), JSON.stringify(events));
  assert.equal(events.find(event => event.type === 'TOOL_CALL_START').localRule, 'Local tool list: Always do');
});

test('a tool that is in no list never runs', async t => {
  const { dispatcher, runtime, events } = await alone(t, [calls(['wipe', {}])], { alwaysDo: ['read'] });
  let ran = false; dispatcher.register('wipe', () => { ran = true; });
  await assert.rejects(runtime.run(input), /Tool deny/); assert.equal(ran, false);
  assert(!/evidence/i.test(JSON.stringify(events)));
});

test('a person approves one exact action, and it runs once', async t => {
  const store = new k.InMemoryCheckpointStore();
  const { dispatcher, gateway, runtime } = await alone(t, [calls(['send', { to: 'a' }])], { askFirst: ['send'] }, { checkpointStore: store });
  let sent = 0; dispatcher.register('send', () => { sent += 1; return 'ok'; });
  const { checkpoint } = await runtime.run(input); const record = await store.get(checkpoint.checkpointId);
  assert.equal(sent, 0);
  await assert.rejects(runtime.resumeFromCheckpoint(checkpoint.checkpointId, {}), /No person has approved/);
  const inbox = new k.ApprovalInbox({ checkpointStore: store, gateway, runtime });
  await assert.rejects(inbox.decide(checkpoint.checkpointId, { decision: 'approve' }, { name: 'agent' }), /named person/);
  const binding = { approvalId: record.approvalId, decisionId: record.decisionId, evidenceId: record.evidenceId, runId: record.runId, agentId: 'agent', toolName: 'send', argumentsHash: record.argumentsHash };
  await assert.rejects(dispatcher.approvals.decide({ ...binding, argumentsHash: k.argumentsHash({ to: 'b' }), decision: 'approve', approver: 'Dana' }), /Unknown local approval/);
  const outcome = await inbox.decide(checkpoint.checkpointId, { decision: 'approve' }, person);
  assert.equal(outcome.runOutcome, 'resumed'); assert.equal(outcome.run.status, 'finished'); assert.equal(sent, 1);
  const again = args => dispatcher.dispatch({ toolName: 'send', args, context: { runId: record.runId, agentId: 'agent' }, approval: binding });
  await assert.rejects(again({ to: 'a' }), /Local decision failed/); await assert.rejects(again({ to: 'b' }), /Local decision failed/); assert.equal(sent, 1);
});

test('without a checkpoint store an approval still runs a tool once', async t => {
  const { dispatcher, runtime } = await alone(t, [calls(['send', {}])], { askFirst: ['send'] });
  let sent = 0; dispatcher.register('send', () => { sent += 1; });
  const { checkpoint } = await runtime.run(input); const p = checkpoint.pending;
  const approval = { approvalId: p.approvalId, decisionId: p.decisionId, evidenceId: p.evidenceId };
  await assert.rejects(runtime.resume(checkpoint, approval)); assert.equal(sent, 0);
  await dispatcher.approvals.decide({ ...p, decision: 'approve', approver: 'Dana' });
  assert.equal((await runtime.resume(checkpoint, approval)).status, 'finished');
  await assert.rejects(runtime.resume(checkpoint, approval)); assert.equal(sent, 1);
});

test('a refused or expired approval ends the run', async t => {
  for (const kind of ['deny', 'expire']) {
    const store = new k.InMemoryCheckpointStore(); const approvals = new k.LocalApprovals(kind === 'expire' ? { expiresInMs: 1 } : {});
    const { dispatcher, gateway, runtime } = await alone(t, [calls(['send', {}])], { askFirst: ['send'], approvals }, { checkpointStore: store });
    let sent = 0; dispatcher.register('send', () => { sent += 1; });
    const { checkpoint } = await runtime.run(input); const inbox = new k.ApprovalInbox({ checkpointStore: store, gateway, runtime });
    if (kind === 'deny') await inbox.decide(checkpoint.checkpointId, { decision: 'deny' }, person);
    else { await new Promise(done => setTimeout(done, 5)); await assert.rejects(inbox.decide(checkpoint.checkpointId, { decision: 'approve' }, person), /expired/); }
    await assert.rejects(runtime.resumeFromCheckpoint(checkpoint.checkpointId, {})); assert.equal(sent, 0);
  }
});

test('approvals kept in a file survive a restart', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'kontexa-local-'));
  const start = async replies => { const store = new k.FileCheckpointStore(join(folder, 'runs.json')); const approvals = new k.LocalApprovals({ store: new k.FileCheckpointStore(join(folder, 'approvals.json')) }); return { store, ...await alone(t, replies, { askFirst: ['send'], approvals }, { checkpointStore: store }) }; };
  const first = await start([calls(['send', { to: 'a' }])]); first.dispatcher.register('send', () => assert.fail('must wait'));
  const { checkpoint } = await first.runtime.run(input);
  const second = await start([]); let sent = 0; second.dispatcher.register('send', () => { sent += 1; });
  const outcome = await new k.ApprovalInbox({ checkpointStore: second.store, gateway: second.gateway, runtime: second.runtime }).decide(checkpoint.checkpointId, { decision: 'approve' }, person);
  assert.equal(outcome.runOutcome, 'resumed'); assert.equal(sent, 1);
});

test('connections cannot be mixed or changed', async t => {
  const { gateway, dispatcher, runtime } = await alone(t, [], { alwaysDo: ['read'] });
  const kognita = { gateway: new k.KognitaGatewayClient({ gatewayUrl: 'http://127.0.0.1:1' }), dispatcher: new k.GovernedToolDispatcher({ proxyUrl: 'http://127.0.0.1:1' }) };
  for (const mix of [{ gateway: kognita.gateway, dispatcher }, { gateway, dispatcher: kognita.dispatcher }]) assert.throws(() => new k.GovernedRuntime({ manifest, ...mix }), /both go through Kognita, or neither/);
  assert.throws(() => new k.GovernedRuntime({ manifest, ...kognita, approvalAdapter: new k.LocalApprovals() }), /connection mode/);
  assert.throws(() => new k.GovernedRuntime({ manifest, gateway, dispatcher, approvalAdapter: new k.LocalApprovals() }), /connection mode/);
  assert.throws(() => new k.GovernedRuntime({ manifest, gateway, dispatcher, checkpointStore: dispatcher.approvals.store }), /own store/);
  for (const key of ['mode', 'gateway', 'dispatcher']) assert.throws(() => { runtime[key] = kognita[key]; }, TypeError);
  const governed = new k.GovernedRuntime({ manifest, ...kognita });
  assert.throws(() => new k.RoutineRunner({ registry: new k.RoutineRegistry(), dispatcher, runtime: governed }), /same connection mode/);
  assert.throws(() => new k.DelegationRunner({ dispatcher, runtime: governed }), /same connection mode/);
  // Kognita is configured and down: the run stops.
  await assert.rejects(governed.run(input), /Kognita gateway request failed/);
});

test('an approval from one mode is not accepted in the other', async t => {
  const store = new k.InMemoryCheckpointStore(); const { dispatcher, runtime } = await alone(t, [calls(['send', {}])], { askFirst: ['send'] }, { checkpointStore: store });
  dispatcher.register('send', () => assert.fail('must not run')); const { checkpoint } = await runtime.run(input);
  const { decisionId, evidenceId, approvalId, runId, agentId, toolName, argumentsHash } = await store.get(checkpoint.checkpointId);
  await dispatcher.approvals.decide({ decisionId, evidenceId, approvalId, runId, agentId, toolName, argumentsHash, decision: 'approve', approver: 'Dana' });
  const kognita = await serve(t, () => [404, {}]);
  const governed = new k.GovernedRuntime({ manifest, gateway: new k.KognitaGatewayClient({ gatewayUrl: kognita.url }), dispatcher: new k.GovernedToolDispatcher({ proxyUrl: kognita.url }), checkpointStore: store });
  governed.dispatcher.register('send', () => assert.fail('must not run'));
  await assert.rejects(governed.resumeFromCheckpoint(checkpoint.checkpointId, {}));
  const other = await alone(t, [], { askFirst: ['send'] }, { checkpointStore: store }); other.dispatcher.register('send', () => assert.fail('must not run'));
  await assert.rejects(other.runtime.resumeFromCheckpoint(checkpoint.checkpointId, {}), /Unknown local approval/);
});

test('a provider key is named, sent safely and never repeated', async t => {
  assert.throws(() => new k.LocalModelClient({ baseUrl: 'https://models.example/v1', apiKey: 'sk-x' }), /Standing credential/);
  assert.throws(() => new k.LocalModelClient({ baseUrl: 'http://models.example/v1', apiKeyEnv: 'PROVIDER_KEY' }), /HTTPS/);
  assert.throws(() => new k.LocalModelClient({ baseUrl: 'https://models.example/v1', apiKeyEnv: 'sk-real key' }), /environment variable/);
  const model = await serve(t, (_body, n) => n === 1 ? [200, text(`key is ${ENV.PROVIDER_KEY}`)] : [401, { error: ENV.PROVIDER_KEY }]);
  const client = new k.LocalModelClient({ baseUrl: model.url, apiKeyEnv: 'PROVIDER_KEY', env: ENV });
  assert.equal((await client.complete({ model: 'm', messages: [] })).choices[0].message.content, 'key is [redacted]');
  await assert.rejects(client.complete({ model: 'm', messages: [] }), error => error.message === 'Model returned HTTP 401' && !JSON.stringify(error, Object.getOwnPropertyNames(error)).includes(ENV.PROVIDER_KEY));
  await assert.rejects(new k.LocalModelClient({ baseUrl: model.url, apiKeyEnv: 'PROVIDER_KEY', env: {} }).complete({ model: 'm', messages: [] }), /PROVIDER_KEY is not set/);
  assert(!JSON.stringify(client).includes(ENV.PROVIDER_KEY));
});

test('a provider cannot supply its own governance references', async t => {
  const model = await serve(t, () => [200, { ...text('x'), governance: { decisionId: 'd', evidenceId: 'e', citations: ['c'] } }]);
  const { governance } = await new k.LocalModelClient({ baseUrl: model.url }).complete({ model: 'm', messages: [] });
  assert.match(governance.evidenceId, /^not-evidence:/); assert.match(governance.decisionId, /^local:/);
});

test('tool lists are checked', () => {
  for (const rules of [{ alwaysDo: 'read' }, { alwaysDo: ['a', 'a'] }, { askFirst: [''] }, { alwaysDo: ['a'], askFirst: ['a'] }, { approvals: {} }]) assert.throws(() => new k.LocalToolDispatcher(rules), TypeError);
});

const skillManifest = { name: 'skill', version: '1.0.0', instructions: 'Follow this', declaredTools: ['read'], declaredPermissions: { scopes: [], entitlements: [], purpose: 'research' } };
const skill = { ...skillManifest, sha256: k.computeSkillHash(skillManifest) };
test('a skill runs alone, with or without a person approving it', async t => {
  for (const rules of [{ alwaysDo: ['read', 'skill.activate'] }, { alwaysDo: ['read'], askFirst: ['skill.activate'] }, { alwaysDo: ['read'] }]) {
    const store = new k.InMemoryCheckpointStore(); const skillRegistry = new k.SkillRegistry(); skillRegistry.register(skill);
    const { dispatcher, gateway, runtime, events } = await alone(t, [calls(['read', {}])], rules, { checkpointStore: store, skillRegistry });
    let read = 0; dispatcher.register('read', () => { read += 1; });
    const run = runtime.run({ ...input, skill: { name: 'skill', version: '1.0.0', sha256: skill.sha256 } });
    if (!rules.askFirst && rules.alwaysDo.length === 1) { await assert.rejects(run, /not allowed/); assert.equal(read, 0); continue; }
    let result = await run;
    if (rules.askFirst) { assert.equal(result.status, 'suspended'); result = (await new k.ApprovalInbox({ checkpointStore: store, gateway, runtime }).decide(result.checkpointId, { decision: 'approve' }, person)).run; }
    assert.equal(result.status, 'finished'); assert.equal(read, 1); assert(!/evidence|citations/i.test(JSON.stringify(events)));
  }
});

test('a routine runs alone, with or without a person approving it', async t => {
  for (const rules of [{ alwaysDo: ['routine.trigger'] }, { askFirst: ['routine.trigger'] }]) {
    const store = new k.InMemoryCheckpointStore(); const { dispatcher, gateway, runtime } = await alone(t, [], rules, { checkpointStore: store });
    const registry = new k.RoutineRegistry(); registry.register({ routineId: 'r', agentId: 'agent', useCase: 'research', purpose: 'research', subject: 's', profileHash: 'p', maxSteps: 2, model: 'm', trigger: { type: 'event', eventName: 'new', schema: {} } });
    const runner = new k.RoutineRunner({ registry, dispatcher, runtime, checkpointStore: store });
    let result = await runner.fire({ routineId: 'r', triggerId: 't1', eventName: 'new', payload: {} });
    if (rules.askFirst) { assert.equal(result.status, 'suspended'); result = await new k.ApprovalInbox({ checkpointStore: store, gateway, routineRunner: runner }).decide(result.checkpointId, { decision: 'approve' }, person); assert.equal(result.runOutcome, 'resumed'); } else assert.equal(result.status, 'fired', JSON.stringify(result));
  }
});

test('an agent hands work to another alone, and the child keeps the same tool list', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'kontexa-local-')); const sandboxProfile = { workspaceRoot: folder }; const { profileHash } = k.createEnvironmentProfile(sandboxProfile);
  for (const mode of ['alwaysDo', 'askFirst']) {
    const store = new k.InMemoryCheckpointStore(); const rules = { alwaysDo: ['start', ...(mode === 'alwaysDo' ? ['agent.delegate'] : [])], askFirst: ['send', ...(mode === 'askFirst' ? ['agent.delegate'] : [])] };
    // Parent asks for the hand-over, then the child asks to send.
    const { dispatcher, gateway, runtime } = await alone(t, mode === 'alwaysDo' ? [calls(['start', {}]), calls(['send', {}])] : [calls(['start', {}]), text('parent waits'), calls(['send', {}])], rules, { checkpointStore: store });
    let sent = 0; let handedOver; const runner = new k.DelegationRunner({ dispatcher, runtime, checkpointStore: store });
    dispatcher.register('send', () => { sent += 1; }, profileHash);
    dispatcher.register('start', async (_args, context) => { handedOver = await runner.delegate({ parentHandle: runner.getActiveRunHandle(context.runId), child: { agentId: 'child', purpose: 'research', subject: 's', allowedTools: ['send'], scopes: [], entitlements: [], permissions: [], sandboxProfile, profileHash, maxSteps: 2, model: 'm', messages: [{ role: 'user', content: 'send it' }] } }); return handedOver.status; }, profileHash);
    await runtime.run({ ...input, subject: 's', scopes: [], entitlements: [], permissions: [], allowedTools: ['start', 'send'], sandboxProfile, profileHash });
    const inbox = new k.ApprovalInbox({ checkpointStore: store, gateway, delegationRunner: runner });
    assert.equal(sent, 0);
    for (let i = 0; i < (mode === 'askFirst' ? 2 : 1); i++) { const [card] = await inbox.list(); assert(card, `${mode} ${i} ${JSON.stringify(handedOver)}`); const outcome = await inbox.decide(card.checkpointId, { decision: 'approve' }, person); assert.equal(outcome.runOutcome, 'resumed'); }
    assert.equal(sent, 1); assert.deepEqual(await inbox.list(), []);
  }
});

test('Kognos is called directly alone, and never directly with Kognita', async t => {
  const kognos = await serve(t, body => [200, { jsonrpc: '2.0', id: body.id, result: { content: [], echo: ENV.KOGNOS_TOKEN } }]);
  const profile = { workspaceRoot: tmpdir(), allowedHosts: [new URL(kognos.url).host], allowedSchemes: ['http:'], allowPrivateNetwork: true };
  const { dispatcher, runtime, model } = await alone(t, [calls(['get_context_pack', { query: 'x' }])], { alwaysDo: ['get_context_pack'] });
  const tools = k.registerKognosTools(dispatcher, { url: `${kognos.url}/mcp`, tokenEnv: 'KOGNOS_TOKEN', env: ENV, profile });
  await runtime.run({ ...input, tools });
  const [{ headers, body }] = kognos.seen; assert.equal(headers.authorization, `Bearer ${ENV.KOGNOS_TOKEN}`);
  assert.deepEqual(Object.keys(headers).filter(name => name.startsWith('x-kognita')), []);
  assert.equal(body.params._meta.agentId, 'agent'); assert(!/evidence|decisionId|local-/.test(JSON.stringify(body)));
  assert(!JSON.stringify(model.seen).includes(ENV.KOGNOS_TOKEN));
  const governed = new k.GovernedToolDispatcher({ proxyUrl: 'http://127.0.0.1:1' });
  for (const options of [{ url: kognos.url }, { proxyUrl: kognos.url }, { proxyUrl: 'http://127.0.0.1:1', tokenEnv: 'KOGNOS_TOKEN' }]) assert.throws(() => k.registerKognosTools(governed, { ...options, profile }));
  assert.throws(() => k.registerKognosTools(new k.LocalToolDispatcher(), { proxyUrl: kognos.url, profile }), /give the Kognos server as url/);
});

test('a refusal inside the governance block is obeyed', async t => {
  const refs = { decisionId: 'd', evidenceId: 'e', citations: ['c'] };
  for (const reply of [{ outcome: 'ALLOW', governance: { ...refs, outcome: 'DENY' } }, { outcome: 'ALLOW', governance: { ...refs, outcomes: ['ALLOW', 'ESCALATE'] } }, { outcome: 'ALLOW', governance: { ...refs, outcome: 'nonsense' } }]) {
    const kognita = await serve(t, () => [200, { ...text('x'), ...reply }]);
    const dispatcher = new k.GovernedToolDispatcher({ proxyUrl: kognita.url }); dispatcher.register('send', () => assert.fail('must not run'));
    await assert.rejects(dispatcher.dispatch({ toolName: 'send', args: {}, context: { runId: 'r', agentId: 'agent' } }));
    await assert.rejects(new k.KognitaGatewayClient({ gatewayUrl: kognita.url }).complete({ model: 'm', messages: [] }));
    const skills = new k.SkillRegistry(); skills.register(skill);
    const activation = await skills.activate({ name: 'skill', version: '1.0.0', sha256: skill.sha256, context: { runId: 'r', agentId: 'agent', purpose: 'research', scopes: [], entitlements: [], workloadToken: 'w' }, allowedTools: ['read'], dispatcher }).catch(() => ({ status: 'blocked' }));
    assert.equal(activation.status, 'blocked');
  }
});

test('doctor checks a model endpoint, and refuses one while Kognita is configured', async t => {
  const model = await serve(t, () => [200, { data: [] }]);
  const doctor = env => new Promise(done => execFile(process.execPath, ['bin/kontexa.js', 'doctor', '--model', model.url], { env: { PATH: process.env.PATH, ...env } }, (error, stdout, stderr) => done({ code: error?.code ?? 0, out: stdout + stderr })));
  const ok = await doctor({}); assert.equal(ok.code, 0); assert.match(ok.out, /local mode, not governed/);
  const refused = await doctor({ KOGNITA_GATEWAY_URL: 'http://127.0.0.1:1' }); assert.equal(refused.code, 1); assert.equal(model.seen.length, 1);
});
