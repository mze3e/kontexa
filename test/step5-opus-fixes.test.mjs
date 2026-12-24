import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { isSecretRef } from '../src/secrets.js';
import { SkillRegistry, computeSkillHash } from '../src/skills.js';
import { scrub } from '../src/step5-common.js';
import { GovernedRuntime } from '../src/runtime.js';
import { GovernedToolDispatcher } from '../src/dispatcher.js';
import { KognitaGatewayClient } from '../src/gateway.js';

test('the runtime loop enforces the current manifest cap against inflated state', async () => {
  const gateway = new KognitaGatewayClient({ gatewayUrl: 'http://localhost:1234' });
  let calls = 0;
  gateway.complete = async () => { calls++; return { decisionId: 'd', evidenceId: 'e', citations: ['c'], choices: [{ message: { tool_calls: [{ id: 't', function: { name: 'x', arguments: '{}' } }] } }] }; };
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'u', authorityLevel: 'Suggest', stepCap: 2 }, gateway, dispatcher: new GovernedToolDispatcher({ proxyUrl: 'http://localhost:1234' }) });
  runtime.tool = async () => ({ status: 'executed' });
  await assert.rejects(runtime.loop({ maxSteps: 25, steps: 0, messages: [], model: 'm', context: { runId: 'r' } }), /step cap/);
  assert.equal(calls, 2);
});

test('secret references may contain credential names', () => {
  assert.equal(isSecretRef('secret://github/token'), true);
  assert.equal(isSecretRef('secret://db/password'), true);
});

test('skill instructions accept newlines and retain integrity checks', () => {
  const skill = { name: 'sample', version: '1.0.0', instructions: 'First line\nSecond line', declaredTools: [], declaredPermissions: { purpose: 'test', scopes: [], entitlements: [] } };
  skill.sha256 = computeSkillHash(skill);
  const registry = new SkillRegistry();
  assert.equal(registry.register(skill).instructions, skill.instructions);
  assert.throws(() => registry.register({ ...skill, name: 'other' }), /hash/i);
});

test('bearer prose is preserved while credential-shaped values are scrubbed', () => {
  assert.equal(scrub('bearer bonds'), 'bearer bonds');
  assert.equal(scrub('Bearer abcdefghijklmnop'), 'Bearer [redacted]');
  assert.equal(scrub('Bearer abcdefghijklmno1'), 'Bearer [redacted]');
  assert.equal(scrub('bearer responsibilities'), 'bearer responsibilities');
});

import { createServer } from 'node:http';
import { once } from 'node:events';
import { argumentsHash } from '../src/dispatcher.js';
import { KognosClient } from '../src/kognos.js';
import { createEnvironmentProfile } from '../src/sandbox.js';

const refs = { decisionId: 'decision', evidenceId: 'evidence', citations: ['source'] };
const identity = { agentId: 'a', runId: 'run', purpose: 'research', workloadToken: 'secret-workload-value' };
function makeRuntime(cap = 2) {
  const gateway = new KognitaGatewayClient({ gatewayUrl: 'http://localhost:1234' });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: 'http://localhost:1234' });
  dispatcher.register('x', () => ({}));
  const events = [];
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'u', authorityLevel: 'Suggest', stepCap: cap }, gateway, dispatcher, hooks: { onEvent: e => events.push(e) } });
  return { runtime, gateway, events };
}
function checkpoint(maxSteps = 20) {
  return { state: { maxSteps, steps: 1, model: 'm', messages: [], context: { agentId: 'a', useCase: 'u', runId: 'run', sessionId: 'session', lineage: { rootRunId: 'root', parentRunId: 'parent' } } }, pending: { ...refs, agentId: 'a', runId: 'run', toolName: 'x', argumentsHash: argumentsHash({}) }, toolCall: { id: 'call', function: { name: 'x', arguments: '{}' } }, remainingCalls: [] };
}
const approval = { decisionId: refs.decisionId, evidenceId: refs.evidenceId };
test('resume clamps edited checkpoints and checkpoints from a higher cap', async () => {
  for (const [cap, savedCap, expected] of [[2, 25, 1], [3, 20, 2]]) {
    const { runtime, gateway } = makeRuntime(cap); let calls = 0;
    runtime.tool = async () => ({ status: 'executed' });
    gateway.complete = async () => { calls++; return { ...refs, choices: [{ message: { tool_calls: [{ id: 'c', function: { name: 'x', arguments: '{}' } }] } }] }; };
    await assert.rejects(runtime.resume(checkpoint(savedCap), approval), /step cap/);
    assert.equal(calls, expected);
  }
  for (const invalid of [0, -1, 1.5, null, '3', undefined]) {
    const { runtime } = makeRuntime();
    const saved = checkpoint(); saved.state.maxSteps = invalid;
    await assert.rejects(runtime.resume(saved, approval), /step cap/);
    await assert.rejects(runtime.loop({ ...checkpoint().state, maxSteps: invalid }), /step cap/);
  }
});
test('fresh runtime resume scrubs the new token and preserves lineage, then clears credentials', async () => {
  const { runtime, gateway, events } = makeRuntime();
  runtime.tool = async () => ({ status: 'executed' });
  gateway.complete = async () => ({ ...refs, choices: [{ message: { content: `echo ${identity.workloadToken}` } }] });
  await runtime.resume(checkpoint(), approval, { workloadToken: identity.workloadToken });
  assert.ok(events.some(e => e.type === 'TEXT_MESSAGE_CONTENT' && e.delta.includes('[redacted]')));
  assert.ok(events.every(e => e.lineage?.rootRunId === 'root'));
  assert.ok(!JSON.stringify(events).includes(identity.workloadToken));
  assert.equal(runtime.credentials.size, 0);
});
test('run clears credentials after finishing, suspending, and failing', async () => {
  for (const mode of ['finish', 'suspend', 'fail']) {
    const { runtime, gateway } = makeRuntime();
    gateway.complete = async () => { if (mode === 'fail') throw new Error('failed'); return { ...refs, choices: [{ message: mode === 'finish' ? { content: 'done' } : { tool_calls: [{ id: 'call', function: { name: 'x', arguments: '{}' } }] } }] }; };
    runtime.tool = async () => ({ status: 'suspended', checkpoint: { ...refs }, ...refs });
    const result = runtime.run({ messages: [], model: 'm', workloadToken: identity.workloadToken });
    if (mode === 'fail') await assert.rejects(result); else assert.equal((await result).status, mode === 'finish' ? 'finished' : 'suspended');
    assert.equal(runtime.credentials.size, 0);
  }
});
test('credential-like environment names remain blocked while secret references work', () => {
  for (const name of ['GITHUB_TOKEN', 'DB_PASSWORD', 'API_KEY']) assert.throws(() => createEnvironmentProfile({ workspaceRoot: '.', allowedEnv: [name] }));
  assert.doesNotThrow(() => createEnvironmentProfile({ workspaceRoot: '.', allowedSecretEnv: ['GITHUB_TOKEN'] }));
  assert.ok(isSecretRef('secret://github/token') && isSecretRef('secret://db/password'));
});
async function proxyFixture(t, proxy) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); requests.push({ path: req.url, body, headers: req.headers });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/decide') return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' }));
    return proxy(req, res, body, requests);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port; const url = `http://127.0.0.1:${port}`;
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const client = new KognosClient({ dispatcher, proxyUrl: `${url}/mcp`, profile: { workspaceRoot: '.', allowedHosts: [`127.0.0.1:${port}`], allowedSchemes: ['http:'], allowPrivateNetwork: true } }); client.register();
  return { client, requests };
}
test('context pack defaults are decided and hashed before proxy execution', async t => {
  const { client, requests } = await proxyFixture(t, (_req, res, body) => res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} })));
  await client.call('get_context_pack', {}, identity);
  const decided = requests[0].body, proxied = requests[1].body.params;
  assert.deepEqual(decided.arguments, { purpose: identity.purpose });
  assert.deepEqual(proxied.arguments, decided.arguments);
  assert.equal(decided.argumentsHash, argumentsHash(proxied.arguments));
  assert.equal(proxied._meta.argumentsHash, decided.argumentsHash);
});
test('proxy governance outcomes fail closed and preserve approval references', async t => {
  for (const governance of [{ outcome: 'deny' }, { outcome: 'BLOCKED' }, { outcome: 'HUMAN_APPROVAL', nested: true }]) {
    const { client } = await proxyFixture(t, (_req, res, body) => res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, governance, result: governance.nested ? { governance: { outcome: 'DENY' } } : {} })));
    await assert.rejects(client.call('health', {}, identity), /denied|deny/i);
  }
  const { client } = await proxyFixture(t, (_req, res, body) => res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { governance: { outcome: 'human_approval', decisionId: 'proxy-decision', evidenceId: 'proxy-evidence', approvalId: 'proxy-approval', expiresAt: '2030-01-01T00:00:00Z' } } })));
  const result = await client.call('health', {}, identity);
  assert.equal(result.status, 'suspended');
  assert.equal(result.decisionId, 'proxy-decision'); assert.equal(result.evidenceId, 'proxy-evidence');
  assert.equal(result.checkpoint.approvalId, 'proxy-approval'); assert.equal(result.checkpoint.expiresAt, '2030-01-01T00:00:00Z');
});
test('MCP sessions are scoped to run, agent, and principal and reset on 404', async t => {
  let count = 0;
  const { client, requests } = await proxyFixture(t, (_req, res, body) => { count++; if (count === 4) { res.writeHead(404); return res.end('{}'); } res.setHeader('Mcp-Session-Id', `session-${count}`); res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} })); });
  await client.call('health', {}, identity);
  await client.call('health', {}, { ...identity, agentId: 'b' });
  await client.call('health', {}, { ...identity, principalId: 'other' });
  await assert.rejects(client.call('health', {}, identity));
  await client.call('health', {}, identity);
  const headers = requests.filter(r => r.path === '/mcp').map(r => r.headers['mcp-session-id']);
  assert.deepEqual(headers, [undefined, undefined, undefined, 'session-1', undefined]);
});

import { RoutineRegistry, RoutineRunner } from '../src/routines.js';
import { InMemoryCheckpointStore } from '../src/checkpoints.js';

test('Batch B: skill approval resumes only after bound verification and carries evidence', async () => {
  let outcome = 'HUMAN_APPROVAL';
  const server = createServer(async (req, res) => { for await (const chunk of req) void chunk; res.end(JSON.stringify({ ...refs, outcome, approvalId: 'approval', expiresAt: '2099-01-01T00:00:00Z' })); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const dispatcher = new GovernedToolDispatcher({ proxyUrl: `http://127.0.0.1:${server.address().port}` });
    const registry = new SkillRegistry(); const manifest = { name: 'sample', version: '1.0.0', instructions: 'One\nTwo', declaredTools: [], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } }; registry.register({ ...manifest, sha256: computeSkillHash(manifest) });
    const checkpointStore = new InMemoryCheckpointStore();
    const input = { name: 'sample', version: '1.0.0', sha256: computeSkillHash(manifest), context: { ...identity, scopes: [], entitlements: [] }, allowedTools: [], dispatcher, checkpointStore };
    const pending = await registry.activate(input); assert.equal(pending.status, 'suspended'); assert.equal(pending.approvalId, 'approval'); assert.equal(pending.expiresAt, '2099-01-01T00:00:00Z');
    await assert.rejects(registry.resumeActivation(pending.checkpointId, { checkpointStore, workloadToken: identity.workloadToken, approvalAdapter: { verify: async request => ({ ...request, approved: false }) } }));
    const activated = await registry.resumeActivation(pending.checkpointId, { checkpointStore, workloadToken: identity.workloadToken, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
    assert.equal(activated.skill.instructions, 'One\nTwo'); assert.equal(activated.evidenceId, refs.evidenceId);
  } finally { server.close(); await once(server, 'close'); }
});

test('Batch B: routine decisions authenticate duplicates, bind events and enforce schedule slots', async () => {
  let outcome = 'ALLOW'; let requests = []; let outage = false;
  const server = createServer(async (req, res) => { let body = ''; for await (const chunk of req) body += chunk; requests.push({ auth: req.headers.authorization, body: JSON.parse(body) }); if (outage || req.headers.authorization !== 'Bearer valid') { res.statusCode = 401; return res.end('{}'); } res.end(JSON.stringify({ ...refs, outcome, approvalId: 'approval', expiresAt: '2099-01-01T00:00:00Z' })); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${server.address().port}`; const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
    const registry = new RoutineRegistry(); const base = { purpose: 'research', subject: 'subject', agentId: 'a', profileHash: 'profile', maxSteps: 2, model: 'model', scopes: ['read'], entitlements: ['one'] };
    registry.register({ ...base, routineId: 'event', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
    registry.register({ ...base, routineId: 'timer', trigger: { type: 'schedule', intervalMs: 60000 } });
    const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
    let calls = 0; let received; runtime.run = async input => { calls++; received = input; return 'ok'; };
    const store = new InMemoryCheckpointStore(); const runner = new RoutineRunner({ registry, dispatcher, runtime, checkpointStore: store, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) }, now: () => Date.parse('2026-01-01T00:01:30Z') });
    const firing = { routineId: 'event', triggerId: 'first', eventName: 'event', payload: { value: 'hello' }, workloadToken: 'valid' };
    outage = true; assert.equal((await runner.fire(firing)).status, 'blocked'); outage = false;
    assert.equal((await runner.fire(firing)).status, 'fired'); assert.equal((await runner.fire({ ...firing, workloadToken: 'invalid' })).status, 'blocked'); assert.equal((await runner.fire({ ...firing, workloadToken: undefined })).status, 'blocked'); assert.equal(calls, 1);
    const decision = requests.find(x => x.body.arguments?.payload); assert.equal(decision.body.arguments.payloadHash, argumentsHash(firing.payload)); assert.equal(decision.body.actorType, 'system'); assert.equal(decision.body.useCase, 'research'); assert.ok(Object.isFrozen(received.event)); assert.deepEqual(received.scopes, ['read']); assert.deepEqual(received.entitlements, ['one']);
    const schedule = { routineId: 'timer', scheduledAt: '2026-01-01T00:01:00Z', workloadToken: 'valid' };
    assert.equal((await runner.fire(schedule)).status, 'fired');
    const duplicateSchedule = await runner.fire({ ...schedule, triggerId: 'changed', scheduledAt: '2026-01-01T00:01:01.000+00:00' }); assert.equal(duplicateSchedule.status, 'blocked'); assert.equal(duplicateSchedule.reason, 'Duplicate trigger'); assert.equal(calls, 2);
    await assert.rejects(runner.fire({ ...schedule, scheduledAt: '2099-01-01T00:00:00Z' })); await assert.rejects(runner.fire({ ...schedule, scheduledAt: '2026-01-01T00:01:31Z' }));
    outcome = 'HUMAN_APPROVAL'; const pending = await runner.fire({ ...firing, triggerId: 'approval' }); assert.equal(pending.status, 'suspended'); assert.ok(pending.checkpointId); outcome = 'ALLOW';
    assert.equal((await runner.resumeTrigger(pending.checkpointId, { workloadToken: 'valid' })).status, 'fired');
    runtime.run = async () => { throw new Error('failure'); }; const failed = await runner.fire({ ...firing, triggerId: 'failed' }); assert.equal(failed.status, 'failed'); assert.equal(failed.decisionId, refs.decisionId); assert.equal(failed.evidenceId, refs.evidenceId);
  } finally { server.close(); await once(server, 'close'); }
});

test('Batch B: model calls and events carry the pinned skill and instructions', async () => {
  const captured = []; const server = createServer(async (req, res) => { let body = ''; for await (const chunk of req) body += chunk; captured.push({ path: req.url, headers: req.headers, body: JSON.parse(body) }); res.end(JSON.stringify(req.url.includes('/chat/') ? { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] } : { ...refs, outcome: 'ALLOW' })); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${server.address().port}`; const registry = new SkillRegistry(); const manifest = { name: 'sample', version: '1.0.0', instructions: 'First\nSecond', declaredTools: [], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } }; const sha256 = computeSkillHash(manifest); registry.register({ ...manifest, sha256 });
    const events = []; const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, dispatcher: new GovernedToolDispatcher({ proxyUrl: url }), gateway: new KognitaGatewayClient({ gatewayUrl: url }), skillRegistry: registry, hooks: { onEvent: event => events.push(event) } });
    await runtime.run({ messages: [], model: 'model', workloadToken: 'valid', purpose: 'research', scopes: [], entitlements: [], skill: { name: 'sample', version: '1.0.0', sha256 } });
    const chat = captured.find(item => item.path.includes('/chat/')); assert.equal(chat.body.messages[0].content, manifest.instructions); const pin = JSON.parse(chat.headers['x-kognita-skill']); assert.equal(pin.sha256, sha256); assert.equal(pin.decisionId, refs.decisionId); assert.equal(pin.evidenceId, refs.evidenceId); assert.ok(events.every(event => event.skill?.sha256 === sha256));
  } finally { server.close(); await once(server, 'close'); }
});

import { FileCheckpointStore } from '../src/checkpoints.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

async function batchBFixture(t) {
  const dir = await mkdtemp(join(process.cwd(), '.batch-b-'));
  const requests = []; let mode = 'ALLOW'; let chatCount = 0;
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); requests.push({ path: req.url, body, headers: req.headers, auth: req.headers.authorization });
    if (req.headers.authorization !== 'Bearer valid' && req.headers['x-kognita-workload-token'] !== 'valid') { res.statusCode = 401; return res.end('{}'); }
    if (req.url.includes('/chat/')) {
      chatCount++;
      return res.end(JSON.stringify({ ...refs, choices: [{ message: chatCount === 1 && mode === 'tool' ? { role: 'assistant', tool_calls: [{ id: 'call', function: { name: 'x', arguments: '{}' } }] } : { role: 'assistant', content: 'done' } }] }));
    }
    const requiresApproval = body.toolName === mode || (mode === 'tool' && body.toolName === 'x' && !body.approval);
    return res.end(JSON.stringify({ ...refs, outcome: requiresApproval ? 'HUMAN_APPROVAL' : 'ALLOW', approvalId: 'approval', expiresAt: '2099-01-01T00:00:00Z', ...(body.approval ? { approval: { ...body.approval, approved: true, approver: 'reviewer', runId: body.runId, agentId: body.agentId, toolName: body.toolName, argumentsHash: body.argumentsHash } } : {}) }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); server.close(); await rm(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url }); dispatcher.register('x', () => ({ ok: true }), 'profile');
  const skills = new SkillRegistry();
  const skill = { name: 'pinned', version: '1.0.0', instructions: 'Follow the pinned instructions.\nSecond line.', declaredTools: ['x'], declaredPermissions: { purpose: 'research', scopes: ['read'], entitlements: ['one'] } };
  skill.sha256 = computeSkillHash(skill); skills.register(skill);
  const pin = { name: skill.name, version: skill.version, sha256: skill.sha256 };
  const path = join(dir, 'checkpoints.json'); const store = new FileCheckpointStore(path);
  const adapter = { verify: async request => ({ ...request, approved: true, approver: 'reviewer' }) };
  const events = []; const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher, skillRegistry: skills, checkpointStore: store, approvalAdapter: adapter, hooks: { onEvent: event => events.push(event) } });
  const registry = new RoutineRegistry(); registry.register({ routineId: 'daily', purpose: 'research', useCase: 'research', subject: 'subject', agentId: 'a', profileHash: 'profile', maxSteps: 3, model: 'model', scopes: ['read'], entitlements: ['one'], skill: pin, trigger: { type: 'schedule', intervalMs: 86400000 } });
  const runner = new RoutineRunner({ registry, skills, dispatcher, runtime, checkpointStore: store, approvalAdapter: adapter, now: () => Date.parse('2026-12-22T09:00:02Z') });
  return { requests, events, skill, pin, runtime, runner, store, path, adapter, setMode: value => { mode = value; } };
}

test('daily schedule canonicalizes all equivalent timestamps and rejects future or premature firing', async t => {
  const f = await batchBFixture(t);
  const base = { routineId: 'daily', workloadToken: 'valid' };
  const times = ['2026-12-22T09:00:00Z', '2026-12-22T09:00:00.000Z', '2026-12-22T09:00:00+00:00', '2026-12-22T09:00:01Z'];
  const results = [];
  for (const [index, scheduledAt] of times.entries()) results.push(await f.runner.fire({ ...base, scheduledAt, triggerId: `changed-${index}` }));
  assert.equal(results[0].status, 'fired');
  assert.ok(results.every(result => result.idempotencyKey === results[0].idempotencyKey));
  assert.ok(results.slice(1).every(result => result.status === 'blocked' && result.reason === 'Duplicate trigger'));
  assert.equal(f.requests.filter(item => item.path.includes('/chat/')).length, 1);
  const decisions = f.requests.filter(item => item.body.toolName === 'routine.trigger');
  assert.equal(decisions.length, 4);
  for (const [index, decision] of decisions.entries()) {
    assert.equal(decision.body.arguments.slot, '2026-12-22T00:00:00.000Z');
    assert.equal(decision.body.arguments.scheduledAt, new Date(times[index]).toISOString());
    assert.equal(decision.body.systemActor, true); assert.equal(decision.body.useCase, 'research');
  }
  for (const scheduledAt of ['2099-01-01T00:00:00Z', '2026-12-22T09:00:03Z']) await assert.rejects(f.runner.fire({ ...base, scheduledAt }), /premature/);
  assert.equal(f.requests.filter(item => item.body.toolName === 'routine.trigger').length, 4);
});

test('pinned skill with scopes and entitlements runs through the bound runtime', async t => {
  const f = await batchBFixture(t);
  const result = await f.runner.fire({ routineId: 'daily', scheduledAt: '2026-12-22T09:00:00Z', workloadToken: 'valid' });
  assert.equal(result.status, 'fired'); assert.equal(result.result.status, 'finished');
  const activation = f.requests.find(item => item.body.toolName === 'skill.activate');
  assert.deepEqual(activation.body.scopes, ['read']); assert.deepEqual(activation.body.entitlements, ['one']);
  assert.equal(f.requests.find(item => item.path.includes('/chat/')).body.messages[0].content, f.skill.instructions);
});

test('runtime tool suspension retains pinned skill and activation evidence through durable resume', async t => {
  const f = await batchBFixture(t); f.setMode('tool');
  const pending = await f.runner.fire({ routineId: 'daily', scheduledAt: '2026-12-22T09:00:00Z', workloadToken: 'valid' });
  assert.equal(pending.status, 'suspended'); assert.ok(pending.checkpointId); assert.equal(pending.approvalId, 'approval');
  const record = await new FileCheckpointStore(f.path).get(pending.checkpointId);
  const expected = { ...f.pin, instructions: f.skill.instructions, decisionId: refs.decisionId, evidenceId: refs.evidenceId, citations: refs.citations };
  const pin = { ...f.pin, decisionId: refs.decisionId, evidenceId: refs.evidenceId };
  assert.deepEqual(record.resumePayload.state.context.skill, expected);
  const before = f.events.length;
  const result = await f.runtime.resumeFromCheckpoint(pending.checkpointId, 'proof', { workloadToken: 'valid' });
  assert.equal(result.status, 'finished');
  const chat = f.requests.filter(item => item.path.includes('/chat/')).at(-1);
  assert.equal(chat.body.messages[0].content, f.skill.instructions);
  assert.deepEqual(JSON.parse(chat.headers['x-kognita-skill']), pin);
  assert.ok(f.events.slice(before).length > 0); assert.ok(f.events.slice(before).every(event => event.skill?.sha256 === pin.sha256 && event.skill.instructions === undefined));
  assert.equal((await f.store.get(pending.checkpointId)).status, 'resumed');
});

test('routine and skill activation approvals survive durable checkpoints and require verification', async t => {
  const f = await batchBFixture(t); f.setMode('routine.trigger');
  const pending = await f.runner.fire({ routineId: 'daily', scheduledAt: '2026-12-22T09:00:00Z', workloadToken: 'valid' });
  assert.equal(pending.status, 'suspended'); assert.ok((await new FileCheckpointStore(f.path).get(pending.checkpointId)));
  f.setMode('ALLOW'); const completed = await f.runner.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' });
  assert.equal(completed.status, 'fired'); assert.equal(completed.result.status, 'finished');
  assert.equal((await f.store.get(pending.checkpointId)).status, 'resumed');
  f.setMode('skill.activate');
  const activation = await f.runtime.run({ model: 'model', messages: [], workloadToken: 'valid', purpose: 'research', scopes: ['read'], entitlements: ['one'], skill: f.pin });
  assert.equal(activation.status, 'suspended'); assert.ok((await new FileCheckpointStore(f.path).get(activation.checkpointId)));
  const registry = f.runtime.skillRegistry;
  await assert.rejects(registry.resumeActivation(activation.checkpointId, { checkpointStore: f.store, workloadToken: 'valid', approvalAdapter: { verify: async request => ({ ...request, approved: false }) } }));
  const resumed = await registry.resumeActivation(activation.checkpointId, { checkpointStore: new FileCheckpointStore(f.path), workloadToken: 'valid', approvalAdapter: f.adapter, approval: 'proof' });
  assert.equal(resumed.status, 'activated'); assert.equal(resumed.skill.instructions, f.skill.instructions); assert.equal(resumed.evidenceId, refs.evidenceId);
});

test('routine reports suspended skill activation with checkpoint and approval references', async t => {
  const f = await batchBFixture(t); f.setMode('skill.activate');
  const result = await f.runner.fire({ routineId: 'daily', scheduledAt: '2026-12-22T09:00:00Z', workloadToken: 'valid' });
  assert.equal(result.status, 'suspended'); assert.ok(result.checkpointId); assert.equal(result.approvalId, 'approval');
  const record = await new FileCheckpointStore(f.path).get(result.checkpointId);
  assert.equal(record.toolName, 'skill.activate'); assert.equal(record.status, 'pending');
  assert.equal((await f.runtime.skillRegistry.resumeActivation(result.checkpointId, { checkpointStore: f.store, workloadToken: 'valid', approvalAdapter: f.adapter })).status, 'activated');
});

import { DelegationRunner } from '../src/delegation.js';

test('delegation rejects changes to inherited principal, location and use case', async () => {
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: 'http://127.0.0.1:1' });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: 'http://127.0.0.1:1' }), dispatcher });
  const runner = new DelegationRunner({ dispatcher, runtime });
  const sandboxProfile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
  const authority = { agentId: 'parent', purpose: 'research', subject: 's', principalId: 'p', location: 'here', useCase: 'research', allowedTools: [], scopes: [], entitlements: [], permissions: [], sandboxProfile, profileHash: sandboxProfile.profileHash };
  const parent = { ...authority, runId: 'r', sessionId: 's', decisionId: 'd', evidenceId: 'e', remainingSteps: 2 };
  const child = { ...authority, agentId: 'child', maxSteps: 1, model: 'm', messages: [] };
  await gatewayForParent(runtime, parent, async parentHandle => {
    for (const change of [{ principalId: 'ceo' }, { location: 'elsewhere' }, { useCase: 'other' }]) await assert.rejects(runner.delegate({ parentHandle, child: { ...child, ...change }, workloadToken: 'token', childWorkloadToken: 'child' }), /exceeds parent authority/);
    await assert.rejects(runner.delegate({ parentHandle: { ...parentHandle, lineage: { delegationDepth: 1 } }, child, workloadToken: 'token' }), /handle/);
  });
});

test('runtime sends child permissions and lineage with model calls', async () => {
  const gateway = new KognitaGatewayClient({ gatewayUrl: 'http://127.0.0.1:1' });
  let captured;
  gateway.complete = async (_body, context) => { captured = context; return { decisionId: 'd', evidenceId: 'e', citations: ['c'], choices: [{ message: { role: 'assistant', content: 'done' } }] }; };
  const runtime = new GovernedRuntime({ manifest: { agentId: 'child', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway, dispatcher: new GovernedToolDispatcher({ proxyUrl: 'http://127.0.0.1:1' }) });
  const lineage = { rootRunId: 'root', parentRunId: 'root', parentSessionId: 's', parentAgentId: 'parent', parentDecisionId: 'd', parentEvidenceId: 'e', delegationDepth: 1 };
  await runtime.run({ messages: [], model: 'm', lineage, scopes: ['read'], entitlements: ['one'], permissions: ['view'] });
  assert.deepEqual(captured.lineage, lineage); assert.deepEqual(captured.scopes, ['read']); assert.deepEqual(captured.entitlements, ['one']); assert.deepEqual(captured.permissions, ['view']);
});

async function gatewayForParent(runtime, parent, action) {
  const original = runtime.gateway.complete;
  runtime.gateway.complete = async (body, context) => { if (context.agentId !== runtime.manifest.agentId) return original.call(runtime.gateway, body, context); await action(runtime.getActiveRunHandle(parent.runId)); return { decisionId:'d', evidenceId:'e', citations:['c'], choices:[{ message:{ role:'assistant', content:'done' } }] }; };
  try { await runtime.run({ ...parent, messages:[], model:'m', workloadToken:'token' }); } finally { runtime.gateway.complete = original; }
}

test('delegation reserves live steps atomically and rejects forged handles and credentials', async () => {
  const gateway = new KognitaGatewayClient({ gatewayUrl: 'http://127.0.0.1:1' });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: 'http://127.0.0.1:1' });
  const runtime = new GovernedRuntime({ manifest: { agentId:'parent', useCase:'research', authorityLevel:'Suggest', stepCap:2 }, gateway, dispatcher });
  const profile = createEnvironmentProfile({ workspaceRoot:process.cwd() });
  const authority = { purpose:'research', subject:'s', allowedTools:[], scopes:[], entitlements:[], permissions:[], sandboxProfile:profile, profileHash:profile.profileHash };
  const parent = { ...authority, runId:'r', sessionId:'s', decisionId:'d', evidenceId:'e' };
  const child = { ...authority, agentId:'child', maxSteps:1, messages:[], model:'m' };
  const runner = new DelegationRunner({ dispatcher, runtime });
  await gatewayForParent(runtime, parent, async handle => {
    await assert.rejects(runner.delegate({ parentHandle:{ ...handle }, child, workloadToken:'token', childWorkloadToken:'child' }), /handle/);
    await assert.rejects(runner.delegate({ parentHandle:handle, child, workloadToken:'token', childWorkloadToken:'token' }), /Distinct/);
    const first = runner.delegate({ parentHandle:handle, child, workloadToken:'token', childWorkloadToken:'child' });
    await assert.rejects(runner.delegate({ parentHandle:handle, child, workloadToken:'token', childWorkloadToken:'child' }), /step cap/);
    await assert.rejects(first);
    assert.equal(handle.remainingSteps, 1);
  });
  assert.equal(runtime.getActiveRunHandle('r'), undefined);
});

test('runtime rejects tools requiring missing delegated permissions or scopes', async () => {
  const gateway = new KognitaGatewayClient({ gatewayUrl:'http://127.0.0.1:1' });
  gateway.complete = async () => ({ decisionId:'d', evidenceId:'e', citations:['c'], choices:[{ message:{ role:'assistant', tool_calls:[{ id:'c', function:{ name:'read', arguments:'{}' } }] } }] });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl:'http://127.0.0.1:1' });
  const handler = () => { throw new Error('must not execute'); };
  dispatcher.register('read', handler);
  const runtime = new GovernedRuntime({ manifest:{ agentId:'a', useCase:'u', authorityLevel:'Suggest', stepCap:1 }, gateway, dispatcher });
  for (const requirements of [{ requiredPermissions:['view'] }, { requiredScopes:['read'] }]) {
    Object.assign(handler, { requiredPermissions: undefined, requiredScopes: undefined }, requirements);
    dispatcher.handlers.get('read').requiredPermissions = handler.requiredPermissions;
    dispatcher.handlers.get('read').requiredScopes = handler.requiredScopes;
    await assert.rejects(runtime.run({ messages:[], model:'m', permissions:[], scopes:[], tools:[{ type:'function', function:{ name:'read', requiredPermissions:[], requiredScopes:[] } }] }), requirements.requiredScopes ? /scopes denied/ : /permissions denied/);
  }
});

test('delegation approval persists without credentials and must be reverified before one resume', async () => {
  let allow = false; let calls = 0; let seenApproval;
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const data = JSON.parse(body); res.setHeader('content-type', 'application/json');
    if (req.url.includes('/chat/')) { calls++; assert.equal(req.headers['x-kognita-workload-token'], 'child-token'); res.end(JSON.stringify({ decisionId:'child-d', evidenceId:'child-e', citations:['c'], choices:[{ message:{ role:'assistant', content:'done' } }] })); }
    else if (req.url.includes('/verify')) { seenApproval = data.approvalId; if (!allow) { res.statusCode = 403; return res.end('{}'); } res.end(JSON.stringify({ ...data, approved: true, approver: 'Pat', approvalId: data.approvalId })); }
    else { seenApproval = data.approvalId; res.end(JSON.stringify({ outcome:allow ? 'ALLOW' : 'HUMAN_APPROVAL', approvalId:'approval', decisionId:'d', evidenceId:'e', citations:['c'] })); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const store = new InMemoryCheckpointStore(); const dispatcher = new GovernedToolDispatcher({ proxyUrl:url });
    const gateway = new KognitaGatewayClient({ gatewayUrl:url });
    const runtime = new GovernedRuntime({ manifest:{ agentId:'parent', useCase:'research', authorityLevel:'Suggest', stepCap:2 }, gateway, dispatcher, checkpointStore:store });
    const profile = createEnvironmentProfile({ workspaceRoot:process.cwd() });
    const authority = { purpose:'research', subject:'s', allowedTools:[], scopes:[], entitlements:[], permissions:[], sandboxProfile:profile, profileHash:profile.profileHash };
    const parent = { ...authority, runId:'r', sessionId:'s', decisionId:'d', evidenceId:'e' };
    const child = { ...authority, agentId:'child', maxSteps:1, messages:[], model:'m' };
    const runner = new DelegationRunner({ dispatcher, runtime, approvalAdapter: { verify: async request => { if (!allow) throw new Error('Kognita did not verify the approval'); return { ...request, approved: true, approver: 'Pat' }; } } }); let suspended;
    await gatewayForParent(runtime, parent, async parentHandle => { suspended = await runner.delegate({ parentHandle, child, workloadToken:'token', childWorkloadToken:'child-token' }); });
    assert.equal(suspended.status, 'suspended');
    assert.ok(!JSON.stringify(await store.get(suspended.checkpointId)).includes('child-token'));
    const input = { checkpointId:suspended.checkpointId, approvalId:'approval', workloadToken:'token', childWorkloadToken:'child-token', approval: 'proof' };
    await assert.rejects(runner.resumeDelegation({ ...input, approvalId:'wrong' }), /mismatch/);
    await assert.rejects(runner.resumeDelegation(input), /verify/);
    allow = true; assert.equal((await runner.resumeDelegation(input)).status, 'delegated');
    assert.equal(calls, 1);
    await assert.rejects(runner.resumeDelegation(input), /pending/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

import { registerGovernedTools } from '../src/tools.js';
import { registerKognosTools } from '../src/kognos.js';
import { ApprovalInbox } from '../src/approvals.js';
import { mkdir, writeFile } from 'node:fs/promises';

test('child approval enters inbox and resumes with child identity without leaking event arguments', async t => {
  const requests = []; let chats = 0;
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); requests.push({ body, headers: req.headers });
    if (req.url.includes('/chat/')) return res.end(JSON.stringify({ ...refs, choices: [{ message: ++chats === 1 ? { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'x', arguments: JSON.stringify({ note: 'sensitive-example-value' }) } }] } : { role: 'assistant', content: 'done' } }] }));
    const pending = body.toolName === 'x' && !body.approval;
    res.end(JSON.stringify({ ...refs, outcome: pending ? 'HUMAN_APPROVAL' : 'ALLOW', approvalId: 'approval-child', expiresAt: '2099-01-01T00:00:00Z', ...(body.approval ? { approval: { ...body.approval, approved: true, approver: 'reviewer', runId: body.runId, agentId: body.agentId, toolName: body.toolName, argumentsHash: body.argumentsHash } } : {}) }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`; const store = new InMemoryCheckpointStore(); const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() }); let invoked;
  dispatcher.register('x', (_args, context) => { invoked = context.agentId; return 'ok'; }, profile.profileHash);
  const events = []; const adapter = { verify: async (request, context) => { assert.equal(context.agentId, 'child'); assert.equal(context.workloadToken, 'child-token'); return { ...request, approved: true }; } };
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 4 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher, approvalAdapter: adapter, hooks: { onEvent: event => events.push(event) } });
  const runner = new DelegationRunner({ dispatcher, runtime, checkpointStore: store });
  const authority = { purpose: 'research', subject: 's', allowedTools: ['x'], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash };
  const parent = { ...authority, runId: 'root', sessionId: 'session', decisionId: 'd', evidenceId: 'e' };
  const child = { ...authority, agentId: 'child', maxSteps: 2, messages: [], model: 'm' }; let result;
  await gatewayForParent(runtime, parent, async parentHandle => { result = await runner.delegate({ parentHandle, child, workloadToken: 'token', childWorkloadToken: 'child-token' }); });
  assert.equal(result.status, 'suspended'); assert.equal(result.approvalId, 'approval-child'); assert.ok(result.checkpointId); assert.equal(result.expiresAt, '2099-01-01T00:00:00Z');
  const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: adapter }); assert.equal((await inbox.list())[0].agentId, 'child');
  const event = events.find(item => item.type === 'APPROVAL_REQUIRED'); assert.ok(event.argumentsHash); assert.ok(!JSON.stringify(event).includes('sensitive-example-value'));
  assert.equal((await runner.resumeChild({ checkpointId: result.checkpointId, approvalId: result.approvalId, childWorkloadToken: 'child-token', approval: 'proof' })).status, 'finished');
  assert.equal(invoked, 'child'); assert.equal((await store.get(result.checkpointId)).status, 'resumed');
  assert.ok(requests.some(item => item.body.toolName === 'x' && item.body.approval && item.body.agentId === 'child'));
});

test('native child tools rebind to narrower workspace and validate before delegation decisions', async t => {
  const dir = await mkdtemp(join(process.cwd(), '.opus-native-')); const narrow = join(dir, 'child'); await mkdir(narrow); await writeFile(join(dir, 'parent-only'), 'private'); t.after(() => rm(dir, { recursive: true, force: true }));
  let decisions = 0; let chats = 0; const server = createServer(async (req, res) => { let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw); if (!req.url.includes('/chat/')) decisions++; const calls = [['file_write', { path: 'a', content: 'hello' }], ['file_read', { path: 'a' }], ['shell_execute', { command: 'pwd', args: [] }], ['file_read', { path: '../parent-only' }]].map(([name, args], i) => ({ id: String(i), function: { name, arguments: JSON.stringify(args) } })); res.end(JSON.stringify(req.url.includes('/chat/') ? { ...refs, choices: [{ message: ++chats === 1 ? { role: 'assistant', tool_calls: calls } : { role: 'assistant', content: 'done' } }] } : { ...refs, outcome: 'ALLOW' })); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`; const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const profile = createEnvironmentProfile({ workspaceRoot: dir, readOnly: false, allowedCommands: ['pwd'], unsafeUnisolatedShell: true }); const childProfile = createEnvironmentProfile({ ...profile, workspaceRoot: narrow, profileHash: undefined });
  const definitions = registerGovernedTools(dispatcher, { profile }); const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 5 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher }); const runner = new DelegationRunner({ dispatcher, runtime });
  const authority = { purpose: 'research', subject: 's', allowedTools: ['file_read', 'file_write', 'shell_execute'], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash };
  const parent = { ...authority, runId: 'r-native', sessionId: 's', decisionId: 'd', evidenceId: 'e' }; const child = { ...authority, agentId: 'child', maxSteps: 2, messages: [], model: 'm', tools: definitions, sandboxProfile: childProfile, profileHash: childProfile.profileHash };
  await gatewayForParent(runtime, parent, async parentHandle => {
    await assert.rejects(runner.delegate({ parentHandle, child: { ...child, maxSteps: 6 }, workloadToken: 'token', childWorkloadToken: 'child' }), /step cap/);
    const original = dispatcher.handlers.get('file_read'); dispatcher.handlers.delete('file_read');
    await assert.rejects(runner.delegate({ parentHandle, child, workloadToken: 'token', childWorkloadToken: 'child' }), /not registered/); dispatcher.handlers.set('file_read', original);
    dispatcher.handlers.set('file_read', { handler: () => {}, profileHash: 'incompatible' });
    await assert.rejects(runner.delegate({ parentHandle, child, workloadToken: 'token', childWorkloadToken: 'child' }), /mismatch/); dispatcher.handlers.set('file_read', original);
    assert.equal(decisions, 0);
    assert.equal((await runner.delegate({ parentHandle, child, workloadToken: 'token', childWorkloadToken: 'child' })).status, 'delegated');
  });
  const restricted = runner.restrictedDispatcher(child); const context = { agentId: 'child', runId: 'child-run', profileHash: childProfile.profileHash };
  assert.equal((await restricted.dispatch({ toolName: 'file_write', args: { path: 'a', content: 'hello' }, context })).status, 'executed');
  assert.equal((await restricted.dispatch({ toolName: 'file_read', args: { path: 'a' }, context })).result, 'hello');
  assert.equal((await restricted.dispatch({ toolName: 'shell_execute', args: { command: 'pwd', args: [] }, context })).result.stdout.trim(), narrow);
  await assert.rejects(restricted.dispatch({ toolName: 'file_read', args: { path: '../parent-only' }, context }), /path|workspace/i);
});

test('remote Kognos binding accepts run profile in normal and delegated runs', async t => {
  let calls = 0; const runs = new Set(); const server = createServer(async (req, res) => { let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw); if (body.jsonrpc) { calls++; return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'ok' }] } })); } if (req.url.includes('/chat/')) { const run = req.headers['x-kognita-run-id']; const first = !runs.has(run); runs.add(run); return res.end(JSON.stringify({ ...refs, choices: [{ message: first ? { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'whoami', arguments: '{}' } }] } : { role: 'assistant', content: 'done' } }] })); } res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' })); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`; const profile = createEnvironmentProfile({ workspaceRoot: process.cwd(), allowedHosts: [`127.0.0.1:${server.address().port}`], allowedSchemes: ['http:'], allowPrivateNetwork: true }); const dispatcher = new GovernedToolDispatcher({ proxyUrl: url }); registerKognosTools(dispatcher, { proxyUrl: url, profile });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  assert.equal((await runtime.run({ runId: 'normal', model: 'm', messages: [], purpose: 'research', workloadToken: 'token', profileHash: profile.profileHash })).status, 'finished');
  const authority = { purpose: 'research', subject: 's', allowedTools: ['whoami'], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash }; const parent = { ...authority, runId: 'r-remote', sessionId: 's', decisionId: 'd', evidenceId: 'e' }; const child = { ...authority, agentId: 'child', maxSteps: 2, messages: [], model: 'm' }; const runner = new DelegationRunner({ dispatcher, runtime });
  await gatewayForParent(runtime, parent, async parentHandle => { assert.equal((await runner.delegate({ parentHandle, child, workloadToken: 'token', childWorkloadToken: 'child' })).status, 'delegated'); });
  assert.equal(calls, 2);
});
