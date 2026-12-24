import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GovernedRuntime } from '../src/runtime.js';
import { GovernedToolDispatcher, argumentsHash } from '../src/dispatcher.js';
import { KognitaGatewayClient } from '../src/gateway.js';
import { SkillRegistry, computeSkillHash } from '../src/skills.js';
import { KognosClient, registerKognosTools } from '../src/kognos.js';
import { RoutineRegistry, RoutineRunner } from '../src/routines.js';
import { DelegationRunner } from '../src/delegation.js';
import { createEnvironmentProfile } from '../src/sandbox.js';
import { InMemoryCheckpointStore } from '../src/checkpoints.js';
import { ApprovalInbox } from '../src/approvals.js';

const refs = { decisionId: 'decision', evidenceId: 'evidence-real', citations: ['RULE-7'] };
const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() });

async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}
function json(res, body, status = 200) { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); }
async function read(req) { let raw = ''; for await (const chunk of req) raw += chunk; return JSON.parse(raw || '{}'); }

test('new defect 1: schedules compare scheduled times while the decision clock advances', async t => {
  let now = Date.parse('2026-12-22T09:00:00Z');
  const url = await listen(t, async (req, res) => { await read(req); now += 30; json(res, { ...refs, outcome: 'ALLOW' }); });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'sec', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'schedule', intervalMs: 1000 } });
  registry.register({ routineId: 'daily', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'schedule', intervalMs: 86400000 } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  let calls = 0;
  runtime.run = async () => { calls++; return { status: 'finished' }; };
  const runner = new RoutineRunner({ registry, dispatcher, runtime, now: () => now });
  for (let i = 0; i < 4; i++) {
    now = Date.parse('2026-12-22T09:00:00Z') + i * 1000;
    assert.equal((await runner.fire({ routineId: 'sec', scheduledAt: new Date(Date.parse('2026-12-22T09:00:00Z') + i * 1000).toISOString(), workloadToken: 'valid' })).status, 'fired');
  }
  assert.equal(calls, 4);
  now = Date.parse('2026-12-22T09:00:02Z');
  assert.equal((await runner.fire({ routineId: 'daily', scheduledAt: '2026-12-22T09:00:00Z', workloadToken: 'valid' })).status, 'fired');
  now = Date.parse('2026-12-23T09:00:00Z');
  assert.equal((await runner.fire({ routineId: 'daily', scheduledAt: '2026-12-23T09:00:00Z', workloadToken: 'valid' })).status, 'fired');
  now = Date.parse('2026-12-21T23:59:56Z');
  const midnight = new RoutineRunner({ registry, dispatcher, runtime, now: () => now });
  const first = await midnight.fire({ routineId: 'daily', scheduledAt: '2026-12-21T23:59:56Z', workloadToken: 'valid' });
  now = Date.parse('2026-12-22T23:59:54Z');
  const second = await midnight.fire({ routineId: 'daily', scheduledAt: '2026-12-22T23:59:54Z', workloadToken: 'valid' });
  assert.equal(first.status, 'fired');
  assert.notEqual(second.status, 'fired');
});

test('new defect 1: a late schedule retry keeps the original scheduled time', async t => {
  let now = Date.parse('2026-12-22T09:00:00Z');
  const url = await listen(t, async (req, res) => { await read(req); now += 20; json(res, { ...refs, outcome: 'ALLOW' }); });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'daily', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'schedule', intervalMs: 86400000 } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  let fail = true;
  runtime.run = async () => { if (fail) throw new Error('outage'); return { status: 'finished' }; };
  const runner = new RoutineRunner({ registry, dispatcher, runtime, now: () => now });
  assert.equal((await runner.fire({ routineId: 'daily', scheduledAt: '2026-12-22T09:00:00Z', workloadToken: 'valid' })).retryable, true);
  fail = false;
  now = Date.parse('2026-12-22T09:30:00Z');
  assert.equal((await runner.fire({ routineId: 'daily', scheduledAt: '2026-12-22T09:30:00Z', workloadToken: 'valid' })).status, 'fired');
  now = Date.parse('2026-12-23T09:00:00Z');
  assert.equal((await runner.fire({ routineId: 'daily', scheduledAt: '2026-12-23T09:00:00Z', workloadToken: 'valid' })).status, 'fired');
});

test('new defect 2: tool marker is saved before the payment handler runs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'marker-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) {
      const tools = (body.messages ?? []).filter(message => message.role === 'tool').length;
      if (tools === 0) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'pay', arguments: '{}' } }] } }] });
      return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] });
    }
    json(res, { ...refs, outcome: 'ALLOW' });
  });
  const path = join(dir, 'dedup.json');
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  let payments = 0; let marked = false;
  dispatcher.register('pay', async () => { marked = Object.values(JSON.parse(await readFile(path, 'utf8'))).some(item => item?.toolRan === true); payments++; return { paid: true }; }, 'p');
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'pay', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 2, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const runner = new RoutineRunner({ registry, dispatcher, runtime, dedupFilePath: path });
  assert.equal((await runner.fire({ routineId: 'pay', triggerId: 'once', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' })).status, 'fired');
  assert.equal(marked, true);
  assert.equal(payments, 1);
});

test('new defect 3 and blocker 8: child and grandchild steps stay inside the parent budget', async t => {
  const modelCalls = {};
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) {
      const agent = req.headers['x-kognita-agent-id'];
      modelCalls[agent] = (modelCalls[agent] ?? 0) + 1;
      if (agent === 'grand' && modelCalls[agent] < 6) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'g', function: { name: 'x', arguments: '{}' } }] } }] });
      if (agent === 'child' || agent === 'grand') return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] });
      if ((modelCalls[agent] ?? 0) < 20) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'p', function: { name: 'x', arguments: '{}' } }] } }] });
      return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] });
    }
    json(res, { ...refs, outcome: 'ALLOW' });
  });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  dispatcher.register('x', () => 'ok', profile.profileHash);
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 12 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const runner = new DelegationRunner({ dispatcher, runtime, maxDelegationDepth: 2 });
  const authority = { purpose: 'research', subject: 's', allowedTools: ['x'], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash, useCase: 'research' };
  const original = runtime.gateway.complete.bind(runtime.gateway);
  runtime.gateway.complete = async (body, context) => {
    const response = await original(body, context);
    if (context.agentId === 'parent' && modelCalls.parent === 1) await runner.delegate({ parentHandle: runtime.getActiveRunHandle(context.runId), child: { ...authority, agentId: 'child', maxSteps: 8, messages: [], model: 'm' }, workloadToken: 'parent-token', childWorkloadToken: 'child-token' });
    if (context.agentId === 'child' && modelCalls.child === 1) await runner.delegate({ parentHandle: runner.getActiveRunHandle(context.runId), child: { ...authority, agentId: 'grand', maxSteps: 6, messages: [], model: 'm' }, workloadToken: 'child-token', childWorkloadToken: 'grand-token' });
    return response;
  };
  await assert.rejects(runtime.run({ messages: [], model: 'm', runId: 'parent-run', workloadToken: 'parent-token', purpose: 'research', subject: 's', profileHash: profile.profileHash, sandboxProfile: profile, allowedTools: ['x'], scopes: [], entitlements: [], permissions: [], decisionId: 'decision', evidenceId: 'evidence-real' }), /step cap/);
  assert.ok(Object.values(modelCalls).reduce((sum, count) => sum + count, 0) <= 12);
});

test('blocker 8: a failed child does not refund steps it already used', async t => {
  const modelCalls = {};
  const url = await listen(t, async (req, res) => {
    await read(req);
    if (req.url.includes('/chat/')) {
      const agent = req.headers['x-kognita-agent-id'];
      modelCalls[agent] = (modelCalls[agent] ?? 0) + 1;
      if (agent === 'child') {
        if (modelCalls[agent] <= 3) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'x', arguments: '{}' } }] } }] });
        return json(res, { error: 'no' }, 500);
      }
      if (modelCalls[agent] < 12) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'p', function: { name: 'x', arguments: '{}' } }] } }] });
      return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] });
    }
    json(res, { ...refs, outcome: 'ALLOW' });
  });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  dispatcher.register('x', () => 'ok', profile.profileHash);
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 5 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const runner = new DelegationRunner({ dispatcher, runtime });
  const authority = { purpose: 'research', subject: 's', allowedTools: ['x'], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash, useCase: 'research' };
  const original = runtime.gateway.complete.bind(runtime.gateway);
  runtime.gateway.complete = async (body, context) => {
    const response = await original(body, context);
    if (context.agentId === 'parent' && modelCalls.parent === 1) {
      const handle = runtime.getActiveRunHandle(context.runId);
      await assert.rejects(runner.delegate({ parentHandle: handle, child: { ...authority, agentId: 'child', maxSteps: 4, messages: [], model: 'm' }, workloadToken: 'parent-token', childWorkloadToken: 'child-token' }));
      assert.throws(() => handle.releaseSteps(3), /step cap/);
    }
    return response;
  };
  await assert.rejects(runtime.run({ messages: [], model: 'm', runId: 'parent-run', workloadToken: 'parent-token', purpose: 'research', subject: 's', profileHash: profile.profileHash, sandboxProfile: profile, allowedTools: ['x'], scopes: [], entitlements: [], permissions: [], decisionId: 'decision', evidenceId: 'evidence-real' }), /step cap/);
  assert.ok((modelCalls.parent ?? 0) + (modelCalls.child ?? 0) <= 5);
});

test('new defect 4: finished Kognos runs release their sessions', async t => {
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url === '/v1/decide') return json(res, { ...refs, outcome: 'ALLOW' });
    if (req.url.includes('/chat/')) {
      const tools = (body.messages ?? []).filter(message => message.role === 'tool').length;
      if (tools === 0) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'health', arguments: '{}' } }] } }] });
      return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] });
    }
    res.setHeader('Mcp-Session-Id', 'sess');
    json(res, { jsonrpc: '2.0', id: body.id, result: { ok: true } });
  });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const client = new KognosClient({ dispatcher, proxyUrl: `${url}/mcp`, profile: { workspaceRoot: '.', allowedHosts: [`127.0.0.1:${new URL(url).port}`], allowedSchemes: ['http:'], allowPrivateNetwork: true } });
  client.register();
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  await runtime.run({ messages: [], model: 'm', runId: 'run-a', workloadToken: 'tok', purpose: 'research' });
  await runtime.run({ messages: [], model: 'm', runId: 'run-b', workloadToken: 'tok', purpose: 'research' });
  assert.equal(client.sessions.size, 0);
});

test('new defect 5: an open routine approval is hidden until Kognita decides', async t => {
  let decisions = 0;
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (body.toolName === 'routine.trigger') { decisions++; if (req.headers.authorization !== 'Bearer valid') return json(res, {}, 401); return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'rap', expiresAt: '2099-01-01T00:00:00Z' }); }
    json(res, { ...refs, outcome: 'ALLOW' });
  });
  const store = new InMemoryCheckpointStore();
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'event', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const runner = new RoutineRunner({ registry, dispatcher, runtime, checkpointStore: store, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  const first = await runner.fire({ routineId: 'event', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  const before = decisions;
  const leaked = await runner.fire({ routineId: 'event', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'wrong' });
  assert.equal(first.status, 'suspended');
  assert.equal(leaked.status, 'blocked');
  assert.equal(leaked.approvalId, undefined);
  assert.equal(leaked.checkpointId, undefined);
  assert.equal(decisions, before + 1);
});

test('Kognita proxy IDs use approval_id and evidence_id, not request_id or citations', async t => {
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url === '/v1/decide') return json(res, { ...refs, outcome: 'ALLOW' });
    json(res, { jsonrpc: '2.0', id: body.id, error: { code: -32003, message: 'HUMAN_APPROVAL', data: { outcome: 'HUMAN_APPROVAL', citations: ['RULE-7'], request_id: 'corr-1', approval_id: 42, evidence_id: 99 } } }, 403);
  });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const client = new KognosClient({ dispatcher, proxyUrl: `${url}/mcp`, profile: { workspaceRoot: '.', allowedHosts: [`127.0.0.1:${new URL(url).port}`], allowedSchemes: ['http:'], allowPrivateNetwork: true } });
  client.register();
  const result = await client.call('health', {}, { agentId: 'agent', runId: 'run', purpose: 'research', workloadToken: 'workload-secret-123' });
  assert.equal(result.status, 'suspended');
  assert.equal(result.checkpoint.approvalId, '42');
  assert.equal(result.evidenceId, '99');
});

test('Kognita proxy keeps the decision evidence ID when the denial omits one', async t => {
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url === '/v1/decide') return json(res, { ...refs, outcome: 'ALLOW', approvalId: 7 });
    json(res, { jsonrpc: '2.0', id: body.id, error: { code: -32003, message: 'DENY', data: { outcome: 'DENY', citations: ['RULE-7'], request_id: 'corr-2' } } }, 403);
  });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const client = new KognosClient({ dispatcher, proxyUrl: `${url}/mcp`, profile: { workspaceRoot: '.', allowedHosts: [`127.0.0.1:${new URL(url).port}`], allowedSchemes: ['http:'], allowPrivateNetwork: true } });
  client.register();
  await assert.rejects(client.call('health', {}, { agentId: 'agent', runId: 'run', purpose: 'research', workloadToken: 'workload-secret-123' }), error => error.evidenceId === 'evidence-real' && error.outcome === 'DENY');
});

test('table 3: resume counts spent steps before applying a lowered cap', async () => {
  const gateway = new KognitaGatewayClient({ gatewayUrl: 'http://127.0.0.1:9' });
  let calls = 0;
  gateway.complete = async () => { calls++; return { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 't', function: { name: 'x', arguments: '{}' } }] } }] }; };
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: 'http://127.0.0.1:9' });
  dispatcher.register('x', () => ({}));
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'u', authorityLevel: 'Suggest', stepCap: 5 }, gateway, dispatcher });
  runtime.tool = async () => ({ status: 'executed' });
  const checkpoint = { state: { maxSteps: 8, steps: 1, remainingSteps: 1, model: 'm', messages: [], context: { agentId: 'a', useCase: 'u', runId: 'run', sessionId: 'session' } }, pending: { ...refs, agentId: 'a', runId: 'run', toolName: 'x', argumentsHash: argumentsHash({}) }, toolCall: { id: 'call', function: { name: 'x', arguments: '{}' } }, remainingCalls: [] };
  await assert.rejects(runtime.resume(checkpoint, { decisionId: refs.decisionId, evidenceId: refs.evidenceId }), /step cap/);
  assert.equal(calls, 0);
});

test('approval proof survives an inbox retry after the claim', async () => {
  const store = new InMemoryCheckpointStore();
  await store.save({ checkpointId: 'cp', runId: 'run', sessionId: 's', agentId: 'a', approvalId: 'ap', decisionId: 'decision', evidenceId: 'evidence-real', toolName: 'pay', toolArgs: {}, argumentsHash: 'h', status: 'pending', resumePayload: { state: { context: { agentId: 'a', runId: 'run' } }, pending: { argumentsHash: 'h' } } });
  let seen;
  let fail = true;
  const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: { decide: async request => ({ ...request, accepted: true, approval: 'proof-token' }), verify: async () => ({ approved: true }) }, resume: async (id, proof) => { await store.claimResuming(id); seen = proof; if (fail) { fail = false; await store.releaseResuming(id); throw new Error('outage'); } return { ok: true }; } });
  assert.equal((await inbox.decide('cp', { decision: 'approve' }, { name: 'Pat' })).runOutcome, 'error');
  assert.equal((await inbox.decide('cp', { decision: 'approve' }, { name: 'Pat' })).runOutcome, 'resumed');
  assert.equal(seen, 'proof-token');
  assert.equal((await store.get('cp'))?.resolution?.approval, 'proof-token');
});

test('routine payment is not repeated after a checkpoint write fails', async t => {
  let payments = 0;
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) {
      const tools = (body.messages ?? []).filter(message => message.role === 'tool').length;
      if (tools === 0) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'pay', arguments: '{}' } }] } }] });
      return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] });
    }
    if (body.toolName === 'routine.trigger') return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'rap', expiresAt: '2099-01-01T00:00:00Z' });
    json(res, { ...refs, outcome: 'ALLOW' });
  });
  const store = new InMemoryCheckpointStore();
  const original = store.markResumed.bind(store);
  let fails = 1;
  store.markResumed = async (...args) => { if (fails-- > 0) throw new Error('checkpoint write failed'); return original(...args); };
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  dispatcher.register('pay', () => { payments++; return { paid: true }; }, 'p');
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'pay', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 2, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const runner = new RoutineRunner({ registry, dispatcher, runtime, checkpointStore: store, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  const pending = await runner.fire({ routineId: 'pay', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  const failed = await runner.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' });
  assert.deepEqual([failed.status, failed.retryable, payments], ['failed', true, 0], 'the approval must be closed before the payment runs');
  assert.equal((await runner.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' })).status, 'fired');
  await assert.rejects(runner.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' }));
  assert.equal(payments, 1);
});

test('lost skill approval ignores tool events from another run', async t => {
  const store = new InMemoryCheckpointStore();
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) {
      if (req.headers['x-kognita-run-id'] === 'skill-run') return json(res, { error: 'skill outage' }, 500);
      return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'o', function: { name: 'pay', arguments: '{}' } }] } }] });
    }
    if (body.toolName === 'skill.activate') return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'skill-ap', expiresAt: '2099-01-01T00:00:00Z' });
    json(res, { ...refs, outcome: 'ALLOW' });
  });
  const registry = new SkillRegistry();
  const manifest = { name: 'sample', version: '1.0.0', instructions: 'Work', declaredTools: ['pay'], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } };
  const sha256 = computeSkillHash(manifest); registry.register({ ...manifest, sha256 });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  dispatcher.register('pay', () => ({ paid: true }), profile.profileHash);
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, dispatcher, gateway: new KognitaGatewayClient({ gatewayUrl: url }), skillRegistry: registry, checkpointStore: store, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  const suspended = await runtime.run({ messages: [], model: 'm', runId: 'skill-run', workloadToken: 'tok', purpose: 'research', skill: { name: 'sample', version: '1.0.0', sha256 }, profileHash: profile.profileHash });
  const other = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, dispatcher, gateway: new KognitaGatewayClient({ gatewayUrl: url }), events: runtime.events });
  let releaseSkill;
  const skillWaiting = new Promise(resolve => { releaseSkill = resolve; });
  const skillComplete = runtime.gateway.complete.bind(runtime.gateway);
  runtime.gateway.complete = async (...args) => { releaseSkill(); await new Promise(resolve => setTimeout(resolve, 30)); return skillComplete(...args); };
  const resume = runtime.resumeFromCheckpoint(suspended.checkpointId ?? suspended.checkpoint?.checkpointId, 'proof', { workloadToken: 'tok' });
  const rejected = assert.rejects(resume);
  await skillWaiting;
  await other.run({ messages: [], model: 'm', runId: 'other-run', workloadToken: 'tok', purpose: 'research', profileHash: profile.profileHash }).catch(() => {});
  await rejected;
  const id = suspended.checkpointId ?? suspended.checkpoint?.checkpointId;
  assert.equal((await store.get(id))?.status, 'approved');
});

test('lost delegation result: approving a child while the parent is running still returns the child', async t => {
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) {
      const agent = req.headers['x-kognita-agent-id'];
      if (agent === 'child') return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'child-done' } }] });
      const started = (body.messages ?? []).some(message => message.role === 'assistant' || message.role === 'tool');
      if (!started) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'x', arguments: '{}' } }] } }] });
      return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'parent-done' } }] });
    }
    if (body.toolName === 'agent.delegate' && !body.approvalId) return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'dap', expiresAt: '2099-01-01T00:00:00Z' });
    if (!body.approval && body.toolName === 'x') return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'tap', expiresAt: '2099-01-01T00:00:00Z' });
    json(res, { ...refs, outcome: 'ALLOW', approval: { approved: true, approver: 'Pat', decisionId: refs.decisionId, evidenceId: refs.evidenceId, runId: body.runId, agentId: body.agentId, toolName: body.toolName, argumentsHash: body.argumentsHash } });
  });
  const store = new InMemoryCheckpointStore();
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  dispatcher.register('x', () => 'ok', profile.profileHash);
  const adapter = { verify: async request => ({ ...request, approved: true, approver: 'Pat' }), decide: async request => ({ ...request, accepted: true, approval: 'proof' }) };
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Act with approval', stepCap: 6 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher, checkpointStore: store, approvalAdapter: adapter });
  const runner = new DelegationRunner({ dispatcher, runtime, checkpointStore: store, approvalAdapter: adapter });
  const authority = { purpose: 'research', subject: 's', allowedTools: ['x'], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash, useCase: 'research' };
  let delegated;
  const original = runtime.gateway.complete.bind(runtime.gateway);
  runtime.gateway.complete = async (body, context) => {
    if (context.agentId === 'parent' && !delegated) delegated = runner.delegate({ parentHandle: runtime.getActiveRunHandle(context.runId), child: { ...authority, agentId: 'child', maxSteps: 2, messages: [], model: 'm' }, workloadToken: 'parent-token', childWorkloadToken: 'child-token' });
    return original(body, context);
  };
  const suspended = await runtime.run({ messages: [], model: 'm', runId: 'parent-run', workloadToken: 'parent-token', purpose: 'research', subject: 's', profileHash: profile.profileHash, sandboxProfile: profile, allowedTools: ['x'], scopes: [], entitlements: [], permissions: [], decisionId: 'decision', evidenceId: 'evidence-real' });
  let releaseParent;
  const parentHold = new Promise(resolve => { releaseParent = resolve; });
  runtime.gateway.complete = async (body, context) => {
    if (context.agentId === 'parent') await parentHold;
    return original(body, context);
  };
  const resume = runtime.resumeFromCheckpoint(suspended.checkpoint.checkpointId, 'proof', { workloadToken: 'parent-token' });
  for (let i = 0; i < 20 && !delegated; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const pending = await delegated;
  const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: adapter, delegationRunner: runner, runtime, workloadTokenProvider: async () => ({ workloadToken: 'parent-token', childWorkloadToken: 'child-token' }) });
  const decided = await inbox.decide(pending.checkpointId, { decision: 'approve' }, { name: 'Pat' });
  releaseParent();
  assert.equal(decided.runOutcome, 'resumed');
  assert.equal(decided.run.status, 'delegated');
  await resume;
});

test('blocker 1: a skill payment is not reopened when the checkpoint write fails', async t => {
  const store = new InMemoryCheckpointStore();
  let payments = 0;
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) {
      const tools = (body.messages ?? []).filter(message => message.role === 'tool').length;
      if (tools === 0) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'pay', arguments: '{}' } }] } }] });
      return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] });
    }
    if (body.toolName === 'skill.activate') return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'skill-ap', expiresAt: '2099-01-01T00:00:00Z' });
    json(res, { ...refs, outcome: 'ALLOW' });
  });
  const registry = new SkillRegistry();
  const manifest = { name: 'sample', version: '1.0.0', instructions: 'Work', declaredTools: ['pay'], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } };
  const sha256 = computeSkillHash(manifest); registry.register({ ...manifest, sha256 });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  dispatcher.register('pay', () => { payments++; return { paid: true }; }, profile.profileHash);
  const original = store.markResumed.bind(store);
  store.markResumed = async () => { throw new Error('checkpoint write failed'); };
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, dispatcher, gateway: new KognitaGatewayClient({ gatewayUrl: url }), skillRegistry: registry, checkpointStore: store, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  const suspended = await runtime.run({ messages: [], model: 'm', runId: 'skill-run', workloadToken: 'tok', purpose: 'research', skill: { name: 'sample', version: '1.0.0', sha256 }, profileHash: profile.profileHash });
  const id = suspended.checkpointId ?? suspended.checkpoint?.checkpointId;
  await assert.rejects(runtime.resumeFromCheckpoint(id, 'proof', { workloadToken: 'tok' }));
  assert.equal(payments, 0, 'the approval must be closed before the payment runs');
  store.markResumed = original;
  assert.equal((await runtime.resumeFromCheckpoint(id, 'proof', { workloadToken: 'tok' })).status, 'finished');
  await assert.rejects(runtime.resumeFromCheckpoint(id, 'proof', { workloadToken: 'tok' }));
  assert.equal(payments, 1);
});
