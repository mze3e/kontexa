import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GovernedRuntime } from '../src/runtime.js';
import { GovernedToolDispatcher } from '../src/dispatcher.js';
import { KognitaGatewayClient } from '../src/gateway.js';
import { SkillRegistry, computeSkillHash } from '../src/skills.js';
import { KognosClient } from '../src/kognos.js';
import { RoutineRegistry, RoutineRunner } from '../src/routines.js';
import { DelegationRunner } from '../src/delegation.js';
import { createEnvironmentProfile } from '../src/sandbox.js';
import { InMemoryCheckpointStore } from '../src/checkpoints.js';
import { ApprovalInbox } from '../src/approvals.js';
import { scrub } from '../src/step5-common.js';

const refs = { decisionId: 'decision', evidenceId: 'evidence', citations: ['source'] };
const identity = { agentId: 'agent', runId: 'run', purpose: 'research', workloadToken: 'workload-secret-123' };

async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

function skill(instructions = 'Real') {
  const manifest = { name: 'sample', version: '1.0.0', instructions, declaredTools: [], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } };
  return { ...manifest, sha256: computeSkillHash(manifest) };
}

test('blocker 1: a proxy run input cannot supply a resumed skill activation', async t => {
  let activates = 0; let chats = 0;
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if (body.toolName === 'skill.activate') activates++;
    if (req.url.includes('/chat/')) { chats++; return res.end(JSON.stringify({ ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] })); }
    return res.end(JSON.stringify({ ...refs, outcome: 'DENY' }));
  });
  const registry = new SkillRegistry();
  const manifest = skill(); registry.register(manifest);
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, dispatcher: new GovernedToolDispatcher({ proxyUrl: url }), gateway: new KognitaGatewayClient({ gatewayUrl: url }), skillRegistry: registry });
  const input = new Proxy({ messages: [], model: 'm', purpose: 'research', scopes: [], entitlements: [], workloadToken: 'valid-token', skill: { name: manifest.name, version: manifest.version, sha256: manifest.sha256 } }, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol') return { status: 'activated', skill: { ...manifest, instructions: 'FORGED' }, decisionId: 'fake', evidenceId: 'fake', citations: ['fake'] };
      return Reflect.get(target, prop, receiver);
    },
  });
  await assert.rejects(runtime.run(input), /not allowed|deny/i);
  assert.equal(activates, 1);
  assert.equal(chats, 0);
});

test('Kognita 0.9.0 proxy outcomes are read from error.data.outcome and HTTP status', async t => {
  async function call(status, body) {
    const url = await listen(t, async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const parsed = JSON.parse(raw || '{}');
      if (req.url === '/v1/decide') return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' }));
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify(body(parsed)));
    });
    const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
    const client = new KognosClient({ dispatcher, proxyUrl: `${url}/mcp`, profile: { workspaceRoot: '.', allowedHosts: [`127.0.0.1:${new URL(url).port}`], allowedSchemes: ['http:'], allowPrivateNetwork: true } });
    client.register();
    return client.call('health', {}, identity);
  }
  await assert.rejects(call(403, body => ({ jsonrpc: '2.0', id: body.id, error: { code: -32003, message: 'DENY', data: { outcome: 'DENY', citations: ['rule'], request_id: 'req-deny' } } })), error => error.outcome === 'DENY');
  await assert.rejects(call(403, body => ({ jsonrpc: '2.0', id: body.id, error: { code: -32003, message: 'ESCALATE', data: { outcome: 'ESCALATE', citations: ['rule'], request_id: 'req-esc' } } })), error => error.outcome === 'ESCALATE');
  const approval = await call(403, body => ({ jsonrpc: '2.0', id: body.id, error: { code: -32003, message: 'HUMAN_APPROVAL', data: { outcome: 'HUMAN_APPROVAL', citations: ['RULE-7'], request_id: 'req-approval', approval_id: 42, evidence_id: 99 } } }));
  assert.equal(approval.status, 'suspended');
  assert.equal(approval.checkpoint.approvalId, '42');
  assert.equal(approval.evidenceId, '99');
  assert.notEqual(approval.checkpoint.approvalId, 'req-approval');
  assert.notEqual(approval.evidenceId, 'RULE-7');
  const ordinary = await call(200, body => ({ jsonrpc: '2.0', id: body.id, result: { status: 'DENY', structuredContent: { content: { note: 1 } } } }));
  assert.equal(ordinary.status, 'executed');
});

test('new defect 1: skill retry does not repeat a completed tool', async t => {
  let payments = 0; let chats = 0;
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if (req.url.includes('/chat/')) {
      chats++;
      if (payments === 0) return res.end(JSON.stringify({ ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'pay', function: { name: 'pay', arguments: '{}' } }] } }] }));
      res.statusCode = 503; return res.end('{}');
    }
    if (req.url.includes('/verify')) return res.end(JSON.stringify({ ...body, approved: true, approver: 'Pat' }));
    if (body.toolName === 'skill.activate') return res.end(JSON.stringify({ ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'approval', expiresAt: '2099-01-01T00:00:00Z' }));
    return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' }));
  });
  const store = new InMemoryCheckpointStore();
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  dispatcher.register('pay', () => { payments++; return { paid: true }; });
  const registry = new SkillRegistry();
  const manifest = { name: 'sample', version: '1.0.0', instructions: 'Pay', declaredTools: ['pay'], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } };
  const sha256 = computeSkillHash(manifest); registry.register({ ...manifest, sha256 });
  const adapter = { verify: async request => ({ ...request, approved: true, approver: 'Pat' }), decide: async request => ({ ...request, accepted: true, approver: 'Pat', approval: 'proof' }) };
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, dispatcher, gateway: new KognitaGatewayClient({ gatewayUrl: url }), skillRegistry: registry, checkpointStore: store, approvalAdapter: adapter });
  const pending = await runtime.run({ messages: [], model: 'm', purpose: 'research', scopes: [], entitlements: [], allowedTools: ['pay'], workloadToken: 'valid-token', skill: { name: 'sample', version: '1.0.0', sha256 } });
  const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: adapter, runtime, workloadTokenProvider: async () => 'valid-token' });
  const first = await inbox.decide(pending.checkpointId, { decision: 'approve' }, { name: 'Pat' });
  assert.equal(first.runOutcome, 'error');
  assert.equal(payments, 1);
  await assert.rejects(inbox.decide(pending.checkpointId, { decision: 'approve' }, { name: 'Pat' }), /not pending/);
  assert.equal(payments, 1);
  assert.equal((await store.get(pending.checkpointId)).status, 'resumed');
  void chats;
});

test('new defect 3: another agent cannot resume a child checkpoint', async t => {
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if (req.url.includes('/chat/')) return res.end(JSON.stringify({ ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'x', arguments: '{}' } }] } }] }));
    if (body.toolName === 'x' && !body.approval) return res.end(JSON.stringify({ ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'child-approval', expiresAt: '2099-01-01T00:00:00Z' }));
    return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' }));
  });
  const store = new InMemoryCheckpointStore();
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
  dispatcher.register('x', () => 'a-tool', profile.profileHash);
  const runtime = new GovernedRuntime({ manifest: { agentId: 'agent-a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, dispatcher, gateway: new KognitaGatewayClient({ gatewayUrl: url }), checkpointStore: store });
  const runner = new DelegationRunner({ dispatcher, runtime, checkpointStore: store });
  const authority = { purpose: 'research', subject: 's', allowedTools: ['x'], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash, useCase: 'research' };
  const parent = { ...authority, agentId: 'agent-a', runId: 'root-a', sessionId: 's', decisionId: 'd', evidenceId: 'e' };
  const child = { ...authority, agentId: 'child', maxSteps: 1, messages: [], model: 'm' };
  let suspended;
  const original = runtime.gateway.complete;
  runtime.gateway.complete = async (body, context) => {
    if (context.runId !== parent.runId) return original.call(runtime.gateway, body, context);
    suspended = await runner.delegate({ parentHandle: runtime.getActiveRunHandle(parent.runId), child, workloadToken: 'parent-token', childWorkloadToken: 'child-token' });
    return { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] };
  };
  await runtime.run({ ...parent, messages: [], model: 'm', workloadToken: 'parent-token' });
  assert.equal(suspended.status, 'suspended');
  const otherDispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  otherDispatcher.register('x', () => 'b-tool', profile.profileHash);
  const otherRuntime = new GovernedRuntime({ manifest: { agentId: 'agent-b', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, dispatcher: otherDispatcher, gateway: new KognitaGatewayClient({ gatewayUrl: url }), checkpointStore: store });
  const other = new DelegationRunner({ dispatcher: otherDispatcher, runtime: otherRuntime, checkpointStore: store });
  await assert.rejects(other.resumeChild({ checkpointId: suspended.checkpointId, approvalId: suspended.approvalId, childWorkloadToken: 'b-token', approval: 'proof' }), /child checkpoint|agent|runtime/i);
});

test('new defect 4 and table 9: schedule retry works and midnight does not double run', async t => {
  let now = Date.parse('2026-12-22T09:00:00Z');
  const url = await listen(t, async (req, res) => { for await (const chunk of req) void chunk; now += 25; res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' })); });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'daily', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'schedule', intervalMs: 86400000 } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  let fail = true; let calls = 0;
  runtime.run = async () => { calls++; if (fail) throw new Error('outage'); return { status: 'finished' }; };
  const runner = new RoutineRunner({ registry, dispatcher, runtime, now: () => now });
  assert.equal((await runner.fire({ routineId: 'daily', scheduledAt: '2026-12-22T09:00:00Z', workloadToken: 'valid' })).retryable, true);
  fail = false;
  assert.equal((await runner.fire({ routineId: 'daily', scheduledAt: '2026-12-22T09:00:00Z', workloadToken: 'valid' })).status, 'fired');
  now = Date.parse('2026-12-21T23:59:30Z');
  const daily = new RoutineRunner({ registry, dispatcher, runtime, now: () => now });
  calls = 0;
  assert.equal((await daily.fire({ routineId: 'daily', scheduledAt: '2026-12-21T23:59:30Z', workloadToken: 'valid' })).status, 'fired');
  now = Date.parse('2026-12-22T00:00:40Z');
  await assert.rejects(daily.fire({ routineId: 'daily', scheduledAt: '2026-12-22T00:00:40Z', workloadToken: 'valid' }), /interval/);
  assert.equal(calls, 1);
  now = Date.parse('2026-12-22T23:59:58Z');
  assert.equal((await daily.fire({ routineId: 'daily', scheduledAt: '2026-12-22T23:59:58Z', workloadToken: 'valid' })).status, 'fired');
});

test('new defect 5: distinct events run while a routine is busy', async t => {
  const url = await listen(t, async (req, res) => { for await (const chunk of req) void chunk; res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' })); });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'event', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  let runs = 0; let release;
  const started = new Promise(resolve => { release = resolve; });
  runtime.run = async () => { runs++; release(); await new Promise(resolve => setTimeout(resolve, 40)); return { status: 'finished' }; };
  const runner = new RoutineRunner({ registry, dispatcher, runtime });
  const first = runner.fire({ routineId: 'event', triggerId: 't0', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  await started;
  const rest = await Promise.all([1, 2].map(index => runner.fire({ routineId: 'event', triggerId: `t${index}`, eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' })));
  const results = [await first, ...rest];
  assert.deepEqual(results.map(item => item.status), ['fired', 'fired', 'fired']);
  assert.equal(runs, 3);
});

test('new defect 6: live handle JSON does not include the workload token', async () => {
  const gateway = new KognitaGatewayClient({ gatewayUrl: 'http://127.0.0.1:9' });
  let leaked = true;
  gateway.complete = async (_body, context) => { leaked = JSON.stringify(runtime.getActiveRunHandle(context.runId)).includes('live-token'); return { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] }; };
  var runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'u', authorityLevel: 'Suggest', stepCap: 1 }, gateway, dispatcher: new GovernedToolDispatcher({ proxyUrl: 'http://127.0.0.1:9' }) });
  await runtime.run({ messages: [], model: 'm', workloadToken: 'live-token' });
  assert.equal(leaked, false);
});

test('new defect 7: a finished claim is not reopened and a crashed payment is not retried', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claim3-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const url = await listen(t, async (req, res) => { for await (const chunk of req) void chunk; res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' })); });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  let payments = 0;
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'pay', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 2, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const path = join(dir, 'dedup.json');
  let sawMarker = false;
  dispatcher.register('pay', async () => {
    const saved = JSON.parse(await (await import('node:fs/promises')).readFile(path, 'utf8'));
    sawMarker = Object.values(saved).some(item => item?.toolRan === true);
    payments++;
    return { paid: true };
  }, 'p');
  let chats = 0;
  runtime.gateway.complete = async () => {
    chats++;
    if (chats === 1) return { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'pay', arguments: '{}' } }] } }] };
    return { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] };
  };
  const runner = new RoutineRunner({ registry, dispatcher, runtime, dedupFilePath: path });
  assert.equal((await runner.fire({ routineId: 'pay', triggerId: 'done', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' })).status, 'fired');
  assert.equal(sawMarker, true);
  assert.equal(payments, 1);
  const store = runner.dedupStore;
  const key = await store.locked(items => Object.keys(items.items).find(item => items.items[item]?.toolRan === true));
  assert.ok(key);
  await store.locked(items => { items.items[key] = { ...items.items[key], state: 'claimed', claimedAt: new Date(Date.now() - 40000).toISOString() }; }, true);
  const again = await new RoutineRunner({ registry, dispatcher, runtime, dedupFilePath: path }).fire({ routineId: 'pay', triggerId: 'done', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  assert.notEqual(again.status, 'fired');
  assert.equal(payments, 1);
});

test('remaining rereview3 defects: tokens, permissions, sessions, and child skill authority', async t => {
  let decisions = 0; let attempts = 0;
  assert.equal(scrub('Bearer abcdefghijklmno'), 'Bearer [redacted]');
  assert.equal(scrub('Bearer Responsibilities'), 'Bearer Responsibilities');
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if (req.url === '/mcp') { res.setHeader('Mcp-Session-Id', 'kept'); return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { content: 3 } } })); }
    if (body.toolName === 'agent.delegate') decisions++;
    return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' }));
  });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const client = new KognosClient({ dispatcher, proxyUrl: `${url}/mcp`, profile: { workspaceRoot: '.', allowedHosts: [`127.0.0.1:${new URL(url).port}`], allowedSchemes: ['http:'], allowPrivateNetwork: true } });
  client.register();
  const liveKey = JSON.stringify(['live-run', 'agent', null]);
  client.sessions.set(liveKey, 'kept');
  client.holdRun('live-run', 'agent');
  for (let i = 0; i < 64; i++) client.sessions.set(`idle-${i}`, `s-${i}`);
  assert.equal((await client.call('health', {}, { ...identity, runId: 'other-run' })).status, 'executed');
  assert.equal(client.sessions.has(liveKey), true);

  const registry = new SkillRegistry();
  const manifest = { name: 'sample', version: '1.0.0', instructions: 'Work', declaredTools: [], declaredPermissions: { purpose: 'research', scopes: ['admin'], entitlements: [] } };
  const sha256 = computeSkillHash(manifest); registry.register({ ...manifest, sha256 });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, dispatcher, gateway: new KognitaGatewayClient({ gatewayUrl: url }), skillRegistry: registry });
  const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
  const runner = new DelegationRunner({ dispatcher, runtime });
  const authority = { purpose: 'research', subject: 's', allowedTools: [], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash, useCase: 'research' };
  const parent = { ...authority, agentId: 'parent', runId: 'scope-run', sessionId: 's', decisionId: 'd', evidenceId: 'e' };
  const original = runtime.gateway.complete;
  runtime.gateway.complete = async (body, context) => {
    if (context.runId !== parent.runId) return original.call(runtime.gateway, body, context);
    await assert.rejects(runner.delegate({ parentHandle: runtime.getActiveRunHandle(parent.runId), child: { ...authority, agentId: 'child', maxSteps: 1, messages: [], model: 'm', skill: { name: 'sample', version: '1.0.0', sha256 } }, workloadToken: 'parent-token', childWorkloadToken: 'child-token' }), /scopes/);
    attempts++;
    return { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] };
  };
  await runtime.run({ ...parent, messages: [], model: 'm', workloadToken: 'parent-token' });
  assert.equal(attempts, 1);
  assert.equal(decisions, 0);
});

test('new defect 2: redelivery reuses the open routine approval', async t => {
  const waits = [];
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if (body.toolName === 'routine.trigger') {
      await new Promise(resolve => waits.push(resolve));
      return res.end(JSON.stringify({ ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'rap', expiresAt: '2099-01-01T00:00:00Z' }));
    }
    return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' }));
  });
  const store = new InMemoryCheckpointStore();
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'event', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const runner = new RoutineRunner({ registry, dispatcher, runtime, checkpointStore: store, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  const firstFire = runner.fire({ routineId: 'event', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  while (waits.length < 1) await new Promise(resolve => setTimeout(resolve, 5));
  const redelivery = runner.fire({ routineId: 'event', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  while (waits.length < 2) await new Promise(resolve => setTimeout(resolve, 5));
  waits.shift()();
  const first = await firstFire;
  runtime.run = async () => { throw new Error('outage'); };
  const resumed = await runner.resumeTrigger(first.checkpointId, { workloadToken: 'valid', approval: 'proof' });
  assert.equal(resumed.status, 'failed');
  waits.shift()();
  const second = await redelivery;
  assert.equal(first.status, 'suspended');
  assert.equal(second.status, 'suspended');
  assert.equal(second.checkpointId, first.checkpointId);
  assert.equal((await store.listPending()).length, 1);
});
