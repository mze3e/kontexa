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

// CodeRabbit: handlerStarted must track actual handler entry, not pre-handler approval consumption,
// so a transient failure before the handler runs leaves the approval retryable instead of permanently spent.
test('a failed pre-handler approval consumption leaves a local approval retryable', async t => {
  const { dispatcher, runtime } = await alone(t, [calls(['send', {}])], { askFirst: ['send'] });
  let sent = 0; dispatcher.register('send', () => { sent += 1; });
  const { checkpoint } = await runtime.run(input); const p = checkpoint.pending;
  const approval = { approvalId: p.approvalId, decisionId: p.decisionId, evidenceId: p.evidenceId };
  await dispatcher.approvals.decide({ ...p, decision: 'approve', approver: 'Dana' });
  const claimResuming = dispatcher.approvals.store.claimResuming.bind(dispatcher.approvals.store);
  let armed = true;
  dispatcher.approvals.store.claimResuming = async id => { if (armed) { armed = false; throw new Error('store unavailable'); } return claimResuming(id); };
  await assert.rejects(runtime.resume(checkpoint, approval), /store unavailable/); assert.equal(sent, 0, 'the handler never started');
  assert.equal((await runtime.resume(checkpoint, approval)).status, 'finished', 'the approval stayed retryable');
  assert.equal(sent, 1);
  await assert.rejects(runtime.resume(checkpoint, approval)); assert.equal(sent, 1, 'a spent approval does not run the handler again');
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
  assert.equal((await client.complete({ model: 'm', messages: [] })).choices[0].message.content, 'key is [REDACTED]');
  await assert.rejects(client.complete({ model: 'm', messages: [] }), error => error.message === 'Model returned HTTP 401' && !JSON.stringify(error, Object.getOwnPropertyNames(error)).includes(ENV.PROVIDER_KEY));
  await assert.rejects(new k.LocalModelClient({ baseUrl: model.url, apiKeyEnv: 'PROVIDER_KEY', env: {} }).complete({ model: 'm', messages: [] }), /named for this key is not set/);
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
  assert.deepEqual(tools.map(tool => tool.function.name), k.DIRECT_BRAIN_TOOLS); assert(!k.DIRECT_BRAIN_TOOLS.includes('propose') && !k.FIRM_BRAIN_TOOLS.includes('remember'));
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

const REFERENCE = /not-evidence:|local:[0-9a-f]{8}|evidenceId|decisionId/i;
test('a failed tool and a returned child run give the model no references', async t => {
  const { model, dispatcher, runtime } = await alone(t, [calls(['read', {}]), calls(['nested', {}])], { alwaysDo: ['read', 'nested'] });
  dispatcher.register('read', () => { throw new Error('no file'); });
  dispatcher.register('nested', (_args, context) => ({ kept: 'local:notes', child: { decisionId: context.governance.decisionId, evidenceId: context.governance.evidenceId, citations: ['rule'], citation: 'x' } }));
  await runtime.run(input); const [first, second] = model.seen[2].body.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
  assert.deepEqual(first, { error: 'no file' }); assert.deepEqual(second, { kept: 'local:notes', child: { citation: 'x' } }); assert(!REFERENCE.test(JSON.stringify(model.seen)));
});

test('the key is removed however the provider spells it', async t => {
  const key = 'sk/abc"def+123'; const escaped = [...key].map(c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
  const inner = JSON.stringify(`{"a":"${escaped}"}`);
  const body = `{"choices":[{"message":{"content":"${escaped} sk\\/abc\\"def+123 ${Buffer.from(key).toString('base64')}","tool_calls":[{"id":"c","type":"function","function":{"name":"x","arguments":${inner}}}]}}]}`;
  const model = await serve(t, () => [200, body]); const client = new k.LocalModelClient({ baseUrl: model.url, apiKeyEnv: 'K', env: { K: `${key} ` } });
  const { message } = (await client.complete({ model: 'm', messages: [] })).choices[0];
  assert.equal(message.content, '[REDACTED] [REDACTED] [REDACTED]'); assert.equal(message.tool_calls[0].function.arguments, '{"a":"[REDACTED]"}');
});

test('Kognos alone cannot claim governance, and says why it refused', async t => {
  const replies = [[403, { error: { data: { outcome: 'DENY', decisionId: ENV.KOGNOS_TOKEN, evidenceId: 'e' } } }], [202, { governance: { outcome: 'HUMAN_APPROVAL', approvalId: ENV.KOGNOS_TOKEN, decisionId: 'd', evidenceId: 'e' } }], [200, { result: { isError: true, content: [{ type: 'text', text: `Already replaced ${ENV.KOGNOS_TOKEN}` }] } }]];
  const kognos = await serve(t, (body, n) => [replies[n - 1][0], { jsonrpc: '2.0', id: body.id, ...replies[n - 1][1] }]);
  const { dispatcher, runtime, model, events } = await alone(t, replies.map(() => calls(['whoami', {}])), { alwaysDo: ['whoami'] });
  k.registerKognosTools(dispatcher, { url: `${kognos.url}/mcp`, tokenEnv: 'KOGNOS_TOKEN', env: ENV, profile: { workspaceRoot: tmpdir(), allowedHosts: [new URL(kognos.url).host], allowedSchemes: ['http:'], allowPrivateNetwork: true } });
  const lineage = { parentRunId: 'p', parentSessionId: 's', parentAgentId: 'a', parentDecisionId: 'd', parentEvidenceId: 'e', delegationDepth: 1, rootRunId: 'p', rootAgentId: 'a' };
  assert.equal((await runtime.run({ ...input, lineage })).status, 'finished');
  const errors = model.seen.at(-1).body.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content).error);
  assert.deepEqual(errors, ['Kognos MCP request failed', 'Kognos MCP request failed', 'Already replaced [REDACTED]']);
  assert(!JSON.stringify([events, model.seen]).includes(ENV.KOGNOS_TOKEN)); assert(!/evidence/i.test(JSON.stringify(events)));
  assert.equal(kognos.seen[0].body.params._meta.lineage.parentRunId, 'p'); assert(!/parentDecisionId|parentEvidenceId/.test(JSON.stringify(kognos.seen.map(call => call.body))));
});

test('runners and the inbox accept approvals from their own mode only', async t => {
  const store = new k.InMemoryCheckpointStore(); const { gateway, dispatcher, runtime } = await alone(t, [], { askFirst: ['routine.trigger'] }, { checkpointStore: store });
  const kognita = new k.KognitaGatewayClient({ gatewayUrl: 'http://127.0.0.1:1' }); const remote = new k.GatewayApprovalAdapter(kognita); const other = new k.LocalApprovals();
  const governedTools = new k.GovernedToolDispatcher({ proxyUrl: 'http://127.0.0.1:1' }); const governed = new k.GovernedRuntime({ manifest, gateway: kognita, dispatcher: governedTools, checkpointStore: store }); const registry = new k.RoutineRegistry();
  const refused = [
    ...[remote, other].flatMap(approvalAdapter => [() => new k.RoutineRunner({ registry, dispatcher, runtime, approvalAdapter }), () => new k.DelegationRunner({ dispatcher, runtime, approvalAdapter }), () => { runtime.approvalAdapter = approvalAdapter; }, () => new k.ApprovalInbox({ checkpointStore: store, runtime, approvalAdapter })]),
    () => new k.RoutineRunner({ registry, dispatcher: new k.LocalToolDispatcher(), runtime }), () => new k.RoutineRunner({ registry, dispatcher: governedTools, runtime: governed, approvalAdapter: other }), () => new k.DelegationRunner({ dispatcher: governedTools, runtime: governed, approvalAdapter: other }),
    () => { governed.approvalAdapter = other; }, () => new k.ApprovalInbox({ checkpointStore: store, gateway: kognita, runtime }), () => new k.ApprovalInbox({ checkpointStore: store, gateway, runtime: governed }), () => new k.ApprovalInbox({ checkpointStore: store, approvalAdapter: other, runtime: governed }), () => new k.ApprovalInbox({ checkpointStore: store, gateway }),
    () => { dispatcher.approvals = other; }, () => { dispatcher.alwaysDo = ['x']; }];
  for (const attempt of refused) assert.throws(attempt, TypeError, String(attempt));
  new k.ApprovalInbox({ checkpointStore: store, gateway, runtime }); new k.ApprovalInbox({ checkpointStore: store, gateway: kognita, runtime: governed }); new k.ApprovalInbox({ checkpointStore: store, approvalAdapter: other });
});

test('approval stores must be separate and last as long as the runs', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'kontexa-local-')); const file = join(folder, 'a.json'); const runs = new k.FileCheckpointStore(file);
  await assert.rejects(alone(t, [], {}, { checkpointStore: runs }), /approvals kept in a file/);
  await assert.rejects(alone(t, [], { approvals: new k.LocalApprovals({ store: new k.FileCheckpointStore(join(folder, 'x', '..', 'a.json')) }) }, { checkpointStore: runs }), /own store/);
});

test('an approver needs a name of their own, and anyone can finish an answer', async () => {
  const approvals = new k.LocalApprovals(); const binding = { decisionId: 'd', evidenceId: 'e', runId: 'r', agentId: 'agent', toolName: 't', argumentsHash: 'h' };
  const { approvalId } = await approvals.open(binding); const answer = (approver, decision = 'approve') => approvals.decide({ ...binding, approvalId, approver, decision });
  for (const name of ['agent', 'agent ', ' Agent', '\uff41gent', 'agent\u200b', 'a\u00adgent', '\u200b']) await assert.rejects(answer(name), /named person/);
  await answer('Dana'); assert.equal((await answer('Lee')).approver, 'Dana'); await assert.rejects(answer('Lee', 'deny'), /already decided/);
});

test('an approval that changes while it is checked cannot be reused', async () => {
  const dispatcher = new k.LocalToolDispatcher({ askFirst: ['send'] }); let sent = 0; dispatcher.register('send', () => { sent += 1; });
  const ask = () => dispatcher.dispatch({ toolName: 'send', args: {}, context: { runId: 'r', agentId: 'agent' } });
  const [first, second] = [(await ask()).checkpoint, (await ask()).checkpoint];
  for (const checkpoint of [first, second]) await dispatcher.approvals.decide({ ...checkpoint, decision: 'approve', approver: 'Dana' });
  const approval = { approvalId: first.approvalId, decisionId: first.decisionId, evidenceId: first.evidenceId };
  const run = () => dispatcher.dispatch({ toolName: 'send', args: {}, context: { runId: 'r', agentId: 'agent' }, approval, beforeHandler: () => { approval.approvalId = second.approvalId; } });
  await run(); approval.approvalId = first.approvalId; await assert.rejects(run()); assert.equal(sent, 1);
});

test('outcomes that are not a list stop the call', async t => {
  const kognita = await serve(t, () => [200, { outcome: 'ALLOW', outcomes: 'ALLOW', decisionId: 'd', evidenceId: 'e', citations: ['c'] }]);
  const dispatcher = new k.GovernedToolDispatcher({ proxyUrl: kognita.url }); dispatcher.register('send', () => assert.fail('must not run'));
  await assert.rejects(dispatcher.dispatch({ toolName: 'send', args: {}, context: { runId: 'r', agentId: 'agent' } }));
});

test('any tool result a run could carry before still finishes a local run', async t => {
  const odd = [/(?<y>\d+)/.exec('2026').groups, Object.assign(Object.create(null), { a: '1' }), { toString: 1 }, { evidenceId: { toString: 1 }, citations: ['kept'] }, { s: Symbol('x') }, '', null, undefined];
  const { model, dispatcher, runtime } = await alone(t, odd.map(() => calls(['read', {}])), { alwaysDo: ['read'] }); let n = 0; dispatcher.register('read', () => odd[n++]);
  const long = new k.GovernedRuntime({ manifest: { ...manifest, stepCap: 20 }, gateway: runtime.gateway, dispatcher });
  assert.equal((await long.run(input)).status, 'finished');
  assert.deepEqual(model.seen.at(-1).body.messages.filter(message => message.role === 'tool').map(message => message.content), ['{"y":"2026"}', '{"a":"1"}', '{"toString":1}', '{"evidenceId":{"toString":1},"citations":["kept"]}', '{}', '""', 'null', 'null']);
});

test('references inside text do not reach the model either', async t => {
  const { model, dispatcher, runtime } = await alone(t, [calls(['read', {}])], { alwaysDo: ['read'] });
  dispatcher.register('read', (_args, { governance }) => JSON.stringify({ evidenceId: governance.evidenceId, decisionId: governance.decisionId, kept: 'yes' }));
  await runtime.run(input); const { content } = model.seen[1].body.messages.at(-1); assert(content.includes('yes') && !/not-evidence:|local:/.test(content), content);
});

test('runners check their stores and keep their approvals', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'kontexa-local-')); const { dispatcher, runtime, gateway } = await alone(t, [], {}); const checkpointStore = new k.FileCheckpointStore(join(folder, 'runs.json'));
  const make = [store => new k.DelegationRunner({ dispatcher, runtime, checkpointStore: store }), store => new k.RoutineRunner({ registry: new k.RoutineRegistry(), dispatcher, runtime, checkpointStore: store }), store => new k.ApprovalInbox({ gateway, runtime, checkpointStore: store })];
  for (const create of make) { assert.throws(() => create(checkpointStore), /approvals kept in a file/); const made = create(new k.InMemoryCheckpointStore()); assert.throws(() => { made.approvalAdapter = {}; }, TypeError); }
});

test('a store of your own may hold the approvals of runs kept in a file', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'kontexa-local-')); const inner = new k.InMemoryCheckpointStore();
  const own = new Proxy({}, { get: (_target, name) => typeof inner[name] === 'function' ? inner[name].bind(inner) : undefined });
  const checkpointStore = new k.FileCheckpointStore(join(folder, 'runs.json'));
  assert((await alone(t, [], { approvals: new k.LocalApprovals({ store: own }) }, { checkpointStore })).runtime);
});

test('a key hidden in JSON inside JSON is removed, and other text is kept as it was', async t => {
  const escape = value => [...value].map(c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
  const kept = '{ "a": 1.0 }'; const hidden = JSON.stringify({ body: `{"token":"${escape(ENV.PROVIDER_KEY)}"}` });
  const model = await serve(t, () => [200, calls(['x', { inner: hidden }])]); const client = new k.LocalModelClient({ baseUrl: model.url, apiKeyEnv: 'PROVIDER_KEY', env: ENV });
  const args = JSON.parse((await client.complete({ model: 'm', messages: [] })).choices[0].message.tool_calls[0].function.arguments);
  assert.equal(JSON.parse(JSON.parse(args.inner).body).token, '[REDACTED]');
  assert.deepEqual(k.scrubSecrets([kept, '{broken'], ['secret'], { nested: true }), [kept, '{broken']);
  const kognos = await serve(t, body => [200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: `{"citations":["${escape(ENV.KOGNOS_TOKEN)}"]}` }] } }]);
  const run = await alone(t, [calls(['whoami', {}])], { alwaysDo: ['whoami'] });
  k.registerKognosTools(run.dispatcher, { url: `${kognos.url}/mcp`, tokenEnv: 'KOGNOS_TOKEN', env: ENV, profile: { workspaceRoot: tmpdir(), allowedHosts: [new URL(kognos.url).host], allowedSchemes: ['http:'], allowPrivateNetwork: true } });
  await run.runtime.run(input); const seen = JSON.stringify([run.events, run.model.seen]);
  assert(seen.includes('[REDACTED]')); assert(!seen.includes(ENV.KOGNOS_TOKEN)); assert(!seen.includes('u006b'));
});

test('references used as names or citations do not leave a local run', async t => {
  const { model, dispatcher, runtime, events } = await alone(t, [calls(['read', {}])], { alwaysDo: ['read'] });
  dispatcher.register('read', (_args, { governance }) => ({ [governance.evidenceId]: 'value', sourceCitations: [governance.evidenceId, 'note.md'] }));
  await runtime.run(input);
  assert(!JSON.stringify([events, model.seen]).includes('not-evidence:'));
  assert.deepEqual(events.find(event => event.type === 'TOOL_CALL_END').sourceCitations, ['note.md']);
});

test('the first answer to a local approval stays, also when two people answer at once', async () => {
  const approvals = new k.LocalApprovals(); const binding = { decisionId: 'd', evidenceId: 'e', runId: 'r', agentId: 'agent', toolName: 't', argumentsHash: 'h' };
  const { approvalId } = await approvals.open(binding);
  const results = await Promise.allSettled([['approve', 'Dana'], ['deny', 'Lee']].map(([decision, approver]) => approvals.decide({ ...binding, approvalId, decision, approver })));
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected']);
  assert.equal((await approvals.verify({ ...binding, approvalId })).approver, 'Dana');
});

test('a key name or an approval store is not mistaken for a key', () => {
  const store = Object.assign(new k.InMemoryCheckpointStore(), { client: { password: 'x' } });
  new k.LocalModelClient({ baseUrl: 'https://models.example/v1', apiKeyEnv: 'OPENAI_API_KEY', env: { OPENAI_API_KEY: 'x' } });
  new k.LocalToolDispatcher({ approvals: new k.LocalApprovals({ store }) });
  assert.throws(() => new k.LocalModelClient({ baseUrl: 'https://models.example/v1', apiKey: 'x' }), /Standing credential/);
});
