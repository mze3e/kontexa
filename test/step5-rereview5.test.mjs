import http from 'node:http';
import { createHash } from 'node:crypto';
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

const refs = { decisionId: 'decision', evidenceId: 'evidence', citations: ['source'] };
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

test('blocker A: an approved routine with dedup retries after an outage and pays once', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'routine-a-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let payments = 0; let modelFails = true;
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) {
      if (modelFails) { modelFails = false; return json(res, { error: 'outage' }, 500); }
      const tools = (body.messages ?? []).filter(message => message.role === 'tool').length;
      if (tools === 0) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'pay', arguments: '{}' } }] } }] });
      return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] });
    }
    if (body.toolName === 'routine.trigger') return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'rap', expiresAt: '2099-01-01T00:00:00Z' });
    json(res, { ...refs, outcome: 'ALLOW' });
  });
  const store = new InMemoryCheckpointStore();
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  dispatcher.register('pay', () => { payments++; return { paid: true }; }, 'p');
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'pay', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 2, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const runner = new RoutineRunner({ registry, dispatcher, runtime, checkpointStore: store, dedupFilePath: join(dir, 'dedup.json'), approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  const pending = await runner.fire({ routineId: 'pay', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: { decide: async request => ({ ...request, accepted: true, approval: 'proof' }), verify: async request => ({ ...request, approved: true, approver: 'Pat' }) }, routineRunner: runner, workloadTokenProvider: async () => 'valid' });
  assert.equal((await inbox.decide(pending.checkpointId, { decision: 'approve' }, { name: 'Pat' })).run.status, 'failed');
  assert.equal((await inbox.decide(pending.checkpointId, { decision: 'approve' }, { name: 'Pat' })).run.status, 'fired');
  assert.equal(payments, 1);
});

test('blocker A: an approved routine that already paid is not paid again after recovery', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'routine-pay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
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
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  dispatcher.register('pay', () => { payments++; return { paid: true }; }, 'p');
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'pay', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 2, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const path = join(dir, 'dedup.json');
  const runner = new RoutineRunner({ registry, dispatcher, runtime, checkpointStore: store, dedupFilePath: path, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  const pending = await runner.fire({ routineId: 'pay', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  const markResumed = store.markResumed.bind(store);
  store.markResumed = async () => { throw new Error('close failed'); };
  const failed = await runner.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' });
  assert.deepEqual([failed.status, failed.retryable, payments], ['failed', true, 0], 'the approval must be closed before the payment runs');
  store.markResumed = markResumed;
  const open = await store.get(pending.checkpointId);
  assert.equal((await runner.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' })).status, 'fired');
  assert.equal(payments, 1);
  // Even if the closed record were restored as resuming, the saved tool marker blocks a second payment.
  store.items[pending.checkpointId] = { ...open, status: 'resuming', claimedAt: new Date(0).toISOString() };
  await store.recoverResuming(pending.checkpointId, 0);
  await assert.rejects(runner.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' }), /already ran/);
  assert.equal(payments, 1);
});

test('blocker B: a second approval closes the checkpoint that already ran', async t => {
  const store = new InMemoryCheckpointStore();
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'health', arguments: '{}' } }] } }] });
    if (req.url === '/v1/decide') {
      if (!body.approval) return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'ap1', expiresAt: '2099-01-01T00:00:00Z' });
      return json(res, { ...refs, outcome: 'ALLOW', approval: { approved: true, approver: 'Pat', decisionId: refs.decisionId, evidenceId: refs.evidenceId, runId: body.runId, agentId: body.agentId, toolName: body.toolName, argumentsHash: body.argumentsHash } });
    }
    json(res, { jsonrpc: '2.0', id: body.id, error: { code: -32003, message: 'HUMAN_APPROVAL', data: { outcome: 'HUMAN_APPROVAL', citations: ['rule'], request_id: 'corr', approval_id: 9, evidence_id: 3 } } }, 403);
  });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const client = new KognosClient({ dispatcher, proxyUrl: `${url}/mcp`, profile: { workspaceRoot: '.', allowedHosts: [`127.0.0.1:${new URL(url).port}`], allowedSchemes: ['http:'], allowPrivateNetwork: true } });
  client.register();
  const runtime = new GovernedRuntime({ manifest: { agentId: 'agent', useCase: 'research', authorityLevel: 'Act with approval', stepCap: 4 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher, checkpointStore: store, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  const first = await runtime.run({ messages: [], model: 'm', runId: 'run', workloadToken: 'tok', purpose: 'research' });
  const second = await runtime.resumeFromCheckpoint(first.checkpoint.checkpointId, 'proof', { workloadToken: 'tok' });
  assert.equal(second.status, 'suspended');
  assert.equal((await store.get(first.checkpoint.checkpointId))?.status, 'resumed');
  assert.equal((await store.get(first.checkpoint.checkpointId))?.resumePayload, undefined);
});

test('a suspended Kognos run keeps its session until the run ends', async t => {
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'health', arguments: '{}' } }] } }] });
    if (req.url === '/v1/decide') {
      if (!body.approval) return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'ap1', expiresAt: '2099-01-01T00:00:00Z' });
      return json(res, { ...refs, outcome: 'ALLOW', approval: { approved: true, approver: 'Pat', decisionId: refs.decisionId, evidenceId: refs.evidenceId, runId: body.runId, agentId: body.agentId, toolName: body.toolName, argumentsHash: body.argumentsHash } });
    }
    res.setHeader('Mcp-Session-Id', 'sess');
    json(res, { jsonrpc: '2.0', id: body.id, error: { code: -32003, message: 'HUMAN_APPROVAL', data: { outcome: 'HUMAN_APPROVAL', citations: ['rule'], approval_id: 9, evidence_id: 3 } } }, 403);
  });
  const store = new InMemoryCheckpointStore();
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const client = new KognosClient({ dispatcher, proxyUrl: `${url}/mcp`, profile: { workspaceRoot: '.', allowedHosts: [`127.0.0.1:${new URL(url).port}`], allowedSchemes: ['http:'], allowPrivateNetwork: true } });
  client.register();
  const runtime = new GovernedRuntime({ manifest: { agentId: 'agent', useCase: 'research', authorityLevel: 'Act with approval', stepCap: 4 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher, checkpointStore: store, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  const first = await runtime.run({ messages: [], model: 'm', runId: 'run', workloadToken: 'tok', purpose: 'research' });
  await runtime.resumeFromCheckpoint(first.checkpoint.checkpointId, 'proof', { workloadToken: 'tok' });
  assert.equal(client.sessions.size, 1);
});

test('denied child skill refunds the reserved parent steps', async t => {
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] });
    if (body.toolName === 'skill.activate') return json(res, { ...refs, outcome: 'DENY' });
    json(res, { ...refs, outcome: 'ALLOW' });
  });
  const registry = new SkillRegistry();
  const manifest = { name: 'sample', version: '1.0.0', instructions: 'Work', declaredTools: [], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } };
  const sha256 = computeSkillHash(manifest); registry.register({ ...manifest, sha256 });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 6 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher, skillRegistry: registry });
  const runner = new DelegationRunner({ dispatcher, runtime });
  const authority = { purpose: 'research', subject: 's', allowedTools: [], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash, useCase: 'research' };
  let remaining;
  const original = runtime.gateway.complete.bind(runtime.gateway);
  runtime.gateway.complete = async (body, context) => {
    const response = await original(body, context);
    if (context.agentId === 'parent') {
      const handle = runtime.getActiveRunHandle(context.runId);
      await assert.rejects(runner.delegate({ parentHandle: handle, child: { ...authority, agentId: 'child', maxSteps: 4, messages: [], model: 'm', skill: { name: 'sample', version: '1.0.0', sha256 } }, workloadToken: 'parent-token', childWorkloadToken: 'child-token' }), /not allowed/);
      remaining = handle.remainingSteps;
    }
    return response;
  };
  await runtime.run({ messages: [], model: 'm', runId: 'parent-run', workloadToken: 'parent-token', purpose: 'research', subject: 's', profileHash: profile.profileHash, sandboxProfile: profile, allowedTools: [], scopes: [], entitlements: [], permissions: [], decisionId: 'decision', evidenceId: 'evidence' });
  assert.equal(remaining, 5);
});

test('adapter responses are not stored whole in the checkpoint', async () => {
  const store = new InMemoryCheckpointStore();
  await store.save({ checkpointId: 'cp', runId: 'run', sessionId: 's', agentId: 'a', approvalId: 'ap', decisionId: 'decision', evidenceId: 'evidence', toolName: 'pay', toolArgs: {}, argumentsHash: 'h', status: 'pending', resumePayload: { state: { context: { agentId: 'a', runId: 'run' } }, pending: { argumentsHash: 'h' } } });
  const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: { decide: async request => ({ ...request, accepted: true, extra: 'do-not-store' }), verify: async () => ({ approved: true }) }, resume: async () => ({ ok: true }) });
  await inbox.decide('cp', { decision: 'approve' }, { name: 'Pat' });
  const resolution = (await store.get('cp'))?.resolution;
  assert.equal(resolution.extra, undefined);
  assert.equal(resolution.approval, undefined);
});

test('tool marker ignores a claim owned by another nonce', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nonce-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'dedup.json');
  let payments = 0;
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) {
      const tools = (body.messages ?? []).filter(message => message.role === 'tool').length;
      if (tools === 0) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'pay', arguments: '{}' } }] } }] });
      return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] });
    }
    json(res, { ...refs, outcome: 'ALLOW' });
  });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  dispatcher.register('pay', () => { payments++; return { paid: true }; }, 'p');
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'pay', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 2, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const runner = new RoutineRunner({ registry, dispatcher, runtime, dedupFilePath: path });
  const original = runtime.gateway.complete.bind(runtime.gateway); let otherPaid = true;
  runtime.gateway.complete = async (...args) => {
    const response = await original(...args);
    await runner.dedupStore.locked(store => { for (const item of Object.values(store.items)) if (item?.state === 'claimed' && item.nonce !== 'other-owner') { item.nonce = 'other-owner'; item.toolRan = otherPaid; } }, true);
    return response;
  };
  const result = await runner.fire({ routineId: 'pay', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  assert.notEqual(result.status, 'fired');
  assert.equal(payments, 0);
  const saved = await runner.dedupStore.locked(store => store.items[result.idempotencyKey]);
  assert.equal(saved.nonce, 'other-owner');
  assert.equal(saved.toolRan, true);
  assert.equal(result.retryable, false);
  assert.notEqual((await runner.fire({ routineId: 'pay', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' })).status, 'fired');
  otherPaid = false;
  const second = await runner.fire({ routineId: 'pay', triggerId: 't2', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  const other = await runner.dedupStore.locked(store => store.items[second.idempotencyKey]);
  assert.equal(other.nonce, 'other-owner'); assert.equal(other.toolRan, false); assert.equal(payments, 0);
});

test('one-minute schedules near the slot edge keep jittered runs', async t => {
  const url = await listen(t, async (req, res) => { await read(req); json(res, { ...refs, outcome: 'ALLOW' }); });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'min', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'schedule', intervalMs: 60000 } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  let calls = 0;
  runtime.run = async () => { calls++; return { status: 'finished' }; };
  for (const jitter of [200, 500, 1000, 2500, 3000]) {
    let now = Date.parse('2026-12-22T09:00:55Z');
    const runner = new RoutineRunner({ registry, dispatcher, runtime, now: () => now });
    for (let i = 0; i < 200; i++) {
      const scheduled = Date.parse('2026-12-22T09:00:55Z') + i * 60000 + (i % 2 ? -jitter : jitter);
      now = Math.max(now, scheduled);
      assert.equal((await runner.fire({ routineId: 'min', scheduledAt: new Date(scheduled).toISOString(), workloadToken: 'valid' })).status, 'fired', `jitter ${jitter} missed firing ${i}`);
    }
  }
  assert.equal(calls, 1000);
});

test('a daily retry with a later time keeps the next day', async t => {
  const url = await listen(t, async (req, res) => { await read(req); json(res, { ...refs, outcome: 'ALLOW' }); });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'daily', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'schedule', intervalMs: 86400000 } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  let fail = true;
  runtime.run = async () => { if (fail) { fail = false; throw new Error('crash'); } return { status: 'finished' }; };
  let now = Date.parse('2026-12-22T09:00:00Z');
  const dir = await mkdtemp(join(tmpdir(), 'crash-slot-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'dedup.json');
  let runner = new RoutineRunner({ registry, dispatcher, runtime, now: () => now, dedupFilePath: path });
  assert.equal((await runner.fire({ routineId: 'daily', scheduledAt: '2026-12-22T09:00:00Z', workloadToken: 'valid' })).status, 'failed');
  await runner.dedupStore.locked(store => { for (const item of Object.values(store.items)) if (item?.state === 'retryable') { item.state = 'claimed'; item.claimedAt = '2000-01-01T00:00:00Z'; } }, true);
  runner = new RoutineRunner({ registry, dispatcher, runtime, now: () => now, dedupFilePath: path });
  now = Date.parse('2026-12-22T09:30:00Z');
  assert.equal((await runner.fire({ routineId: 'daily', scheduledAt: '2026-12-22T09:30:00Z', workloadToken: 'valid' })).status, 'fired');
  now = Date.parse('2026-12-23T09:00:00Z');
  assert.equal((await runner.fire({ routineId: 'daily', scheduledAt: '2026-12-23T09:00:00Z', workloadToken: 'valid' })).status, 'fired');
});

test('a used routine approval stays closed when its tool requests another approval and the close write fails', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nested-approval-')); t.after(() => rm(dir, { recursive: true, force: true }));
  let toolApprovals = 0;
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'pay', arguments: '{}' } }] } }] });
    if (body.toolName === 'routine.trigger') return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'routine-ap' });
    if (body.toolName === 'pay') return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: `pay-${++toolApprovals}` });
    json(res, { ...refs, outcome: 'ALLOW' });
  });
  for (const dedupFilePath of [undefined, join(dir, 'dedup.json')]) {
    const store = new InMemoryCheckpointStore();
    const dispatcher = new GovernedToolDispatcher({ proxyUrl: url }); dispatcher.register('pay', () => 'paid', 'p');
    const registry = new RoutineRegistry(); registry.register({ routineId: 'pay', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 2, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
    const adapter = { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) };
    const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher, checkpointStore: store, approvalAdapter: adapter });
    const runner = new RoutineRunner({ registry, dispatcher, runtime, checkpointStore: store, approvalAdapter: adapter, dedupFilePath });
    const pending = await runner.fire({ routineId: 'pay', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
    const close = store.handoff.bind(store); let fail = true;
    store.handoff = async (...args) => { await close(...args); if (fail) { fail = false; throw new Error('write reported as failed'); } };
    const before = toolApprovals;
    const result = await runner.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' });
    assert.deepEqual([result.status, result.retryable], ['failed', false]);
    assert.equal((await store.get(pending.checkpointId)).status, 'resumed');
    await assert.rejects(runner.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' }));
    assert.equal(toolApprovals, before + 1);
    assert.equal((await store.listPending()).filter(item => item.toolName === 'pay').length, 1);
  }
});

test('dedup write failure releases a routine approval for retry', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'resume-lock-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const url = await listen(t, async (req, res) => { await read(req); json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'ap' }); });
  const store = new InMemoryCheckpointStore(); const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new RoutineRegistry(); registry.register({ routineId: 'job', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher }); runtime.run = async () => ({ status: 'finished' });
  const runner = new RoutineRunner({ registry, dispatcher, runtime, checkpointStore: store, dedupFilePath: join(dir, 'd'), approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  const pending = await runner.fire({ routineId: 'job', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  const locked = runner.dedupStore.locked.bind(runner.dedupStore); runner.dedupStore.locked = async () => { throw new Error('disk'); };
  await assert.rejects(runner.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' }));
  assert.equal((await store.get(pending.checkpointId)).status, 'approved');
  runner.dedupStore.locked = locked;
  assert.equal((await runner.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' })).status, 'fired');
});

test('inbox reports a failed approved run as an error', async () => {
  const store = new InMemoryCheckpointStore();
  await store.save({ checkpointId: 'cp-fail', runId: 'r', agentId: 'a', approvalId: 'ap', decisionId: 'd', evidenceId: 'e', toolName: 'x', argumentsHash: 'h', status: 'pending' });
  const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: { decide: async request => ({ ...request, accepted: true }), verify: async () => ({}) }, resume: async () => ({ status: 'failed', retryable: true }) });
  const result = await inbox.decide('cp-fail', { decision: 'approve' }, { name: 'Pat' });
  assert.equal(result.runOutcome, 'error'); assert.equal(result.retryable, true);
});

test('retrying a failed promoted edge slot uses the same slot', async t => {
  const url = await listen(t, async (req, res) => { await read(req); json(res, { ...refs, outcome: 'ALLOW' }); });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url }); const registry = new RoutineRegistry();
  registry.register({ routineId: 'min', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'schedule', intervalMs: 60000 } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  let calls = 0; runtime.run = async () => { if (++calls === 2) throw new Error('outage'); return { status: 'finished' }; };
  let now = Date.parse('2026-12-22T09:00:55.200Z'); const runner = new RoutineRunner({ registry, dispatcher, runtime, now: () => now });
  assert.equal((await runner.fire({ routineId: 'min', scheduledAt: new Date(now).toISOString(), workloadToken: 'valid' })).status, 'fired');
  now += 59600; const scheduledAt = new Date(now).toISOString();
  assert.equal((await runner.fire({ routineId: 'min', scheduledAt, workloadToken: 'valid' })).status, 'failed');
  assert.equal((await runner.fire({ routineId: 'min', scheduledAt, workloadToken: 'valid' })).status, 'fired');
});

test('a lost edge run retried a little later reuses the failed slot instead of reporting a duplicate', async t => {
  const url = await listen(t, async (req, res) => { await read(req); json(res, { ...refs, outcome: 'ALLOW' }); });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url }); const registry = new RoutineRegistry();
  registry.register({ routineId: 'min', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'schedule', intervalMs: 60000 } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  let calls = 0; runtime.run = async () => { if (++calls === 2) throw new Error('outage'); return { status: 'finished' }; };
  let now = Date.parse('2026-12-22T09:00:55.200Z'); const runner = new RoutineRunner({ registry, dispatcher, runtime, now: () => now });
  assert.equal((await runner.fire({ routineId: 'min', scheduledAt: new Date(now).toISOString(), workloadToken: 'valid' })).status, 'fired');
  now += 59600; const scheduledAt = new Date(now).toISOString();
  assert.equal((await runner.fire({ routineId: 'min', scheduledAt, workloadToken: 'valid' })).status, 'failed');
  now += 100; const retryAt = new Date(now).toISOString();
  const retried = await runner.fire({ routineId: 'min', scheduledAt: retryAt, workloadToken: 'valid' });
  assert.equal(retried.status, 'fired');
  assert.equal(calls, 3);
});

test('a lost edge run retried after a crash and restart reuses the failed slot instead of reporting a duplicate', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'crash-edge-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const dedupFilePath = join(dir, 'dedup.json');
  const url = await listen(t, async (req, res) => { await read(req); json(res, { ...refs, outcome: 'ALLOW' }); });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url }); const registry = new RoutineRegistry();
  registry.register({ routineId: 'min', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'schedule', intervalMs: 60000 } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  let calls = 0; runtime.run = async () => { if (++calls === 2) throw new Error('outage'); return { status: 'finished' }; };
  let now = Date.parse('2026-12-22T09:00:55.200Z');
  let runner = new RoutineRunner({ registry, dispatcher, runtime, now: () => now, dedupFilePath });
  assert.equal((await runner.fire({ routineId: 'min', scheduledAt: new Date(now).toISOString(), workloadToken: 'valid' })).status, 'fired');
  now += 59600; const scheduledAt = new Date(now).toISOString();
  assert.equal((await runner.fire({ routineId: 'min', scheduledAt, workloadToken: 'valid' })).status, 'failed');
  // Simulate a crash and restart: a brand new runner instance with no in-memory state, only the
  // dedup file on disk, retries a little later than the exact failed scheduledAt.
  now += 100; const retryAt = new Date(now).toISOString();
  runner = new RoutineRunner({ registry, dispatcher, runtime, now: () => now, dedupFilePath });
  const retried = await runner.fire({ routineId: 'min', scheduledAt: retryAt, workloadToken: 'valid' });
  assert.equal(retried.status, 'fired');
  assert.equal(calls, 3);
});

test('a process that loses its claim does not keep blocking a trigger another process can still retry', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lost-claim-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const dedupFilePath = join(dir, 'dedup.json');
  const url = await listen(t, async (req, res) => { await read(req); json(res, { ...refs, outcome: 'ALLOW' }); });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url }); const registry = new RoutineRegistry();
  registry.register({ routineId: 'job', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  // Process A claims the trigger and hangs long enough to go stale.
  const runnerA = new RoutineRunner({ registry, dispatcher, runtime, dedupFilePath });
  const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
  const aStarted = deferred(); const bStarted = deferred(); const releaseA = deferred();
  const claim = () => runnerA.dedupStore.locked(store => Object.values(store.items).find(item => item?.nonce));
  runtime.run = async () => { aStarted.resolve(); await releaseA.promise; throw new Error('A hangs then fails'); };
  const pendingA = runnerA.fire({ routineId: 'job', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  await aStarted.promise;
  const nonceA = (await claim()).nonce;
  await runnerA.dedupStore.locked(store => { for (const item of Object.values(store.items)) if (item?.state === 'claimed') item.claimedAt = new Date(0).toISOString(); }, true);
  // Process B steals the stale claim and also fails without running the tool.
  const runnerB = new RoutineRunner({ registry, dispatcher, runtime, dedupFilePath });
  runtime.run = async () => { bStarted.resolve(); throw new Error('B fails before a tool'); };
  const pendingB = runnerB.fire({ routineId: 'job', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  await bStarted.promise;
  assert.notEqual((await claim()).nonce, nonceA, 'B must own the claim before A fails');
  const resultB = await pendingB;
  assert.equal(resultB.status, 'failed');
  assert.equal(resultB.retryable, true);
  releaseA.resolve();
  assert.notEqual((await pendingA).status, 'fired');
  // A later retry (which could land back on process A) must not be blocked by A's own stale cache.
  runtime.run = async () => ({ status: 'finished' });
  const retried = await runnerA.fire({ routineId: 'job', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  assert.equal(retried.status, 'fired');
});

test('denying a Kognos approval releases the registered client session', async t => {
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'health', arguments: '{}' } }] } }] });
    if (req.url === '/v1/decide') return json(res, { ...refs, outcome: 'ALLOW' });
    res.setHeader('Mcp-Session-Id', 'session');
    json(res, { jsonrpc: '2.0', id: body.id, error: { code: -32003, message: 'HUMAN_APPROVAL', data: { outcome: 'HUMAN_APPROVAL', approval_id: 9, evidence_id: 3 } } }, 403);
  });
  const store = new InMemoryCheckpointStore(); const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const client = new KognosClient({ dispatcher, proxyUrl: `${url}/mcp`, profile: { workspaceRoot: '.', allowedHosts: [`127.0.0.1:${new URL(url).port}`], allowedSchemes: ['http:'], allowPrivateNetwork: true } }); client.register();
  const runtime = new GovernedRuntime({ manifest: { agentId: 'agent', useCase: 'research', authorityLevel: 'Act with approval', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher, checkpointStore: store });
  const run = await runtime.run({ messages: [], model: 'm', runId: 'run', workloadToken: 'tok', purpose: 'research' });
  assert.equal(client.sessions.size, 1);
  const inbox = new ApprovalInbox({ checkpointStore: store, runtime, approvalAdapter: { decide: async request => ({ ...request, accepted: true }) } });
  await inbox.decide(run.checkpoint.checkpointId, { decision: 'deny' }, { name: 'Pat' });
  assert.equal(client.sessions.size, 0);
});

test('approved delegation retries an outage before a tool but closes before side effects', async () => {
  const store = new InMemoryCheckpointStore(); const dispatcher = new GovernedToolDispatcher({ proxyUrl: 'http://localhost' });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: 'http://localhost' }), dispatcher });
  const adapter = { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) };
  const runner = new DelegationRunner({ dispatcher, runtime, checkpointStore: store, approvalAdapter: adapter });
  const payload = { kind: 'delegation', parent: { agentId: 'parent', useCase: 'research', runId: 'r', sessionId: 's', purpose: 'research', subject: 's' }, child: { allowedTools: [] }, lineage: { rootAgentId: 'parent' }, runId: 'child' };
  const setup = id => store.save({ checkpointId: id, kind: 'delegation', runId: 'r', agentId: 'parent', approvalId: 'ap', decisionId: 'd', evidenceId: 'e', toolName: 'agent.delegate', argumentsHash: 'hash', status: 'approved', resumePayload: payload });
  const args = id => ({ checkpointId: id, approvalId: 'ap', workloadToken: 'parent-token', childWorkloadToken: 'child-token' });
  await setup('outage'); let attempts = 0;
  runner.execute = async () => { if (++attempts === 1) throw new Error('model outage'); return { status: 'delegated' }; };
  await assert.rejects(runner.resumeDelegation(args('outage')), /outage/);
  assert.equal((await store.get('outage')).status, 'approved');
  assert.equal((await runner.resumeDelegation(args('outage'))).status, 'delegated');
  await setup('side-effect'); runner.execute = async (...parameters) => { await parameters.at(-1)(); throw new Error('after tool'); };
  await assert.rejects(runner.resumeDelegation(args('side-effect')), /after tool/);
  assert.equal((await store.get('side-effect')).status, 'resumed');
  await assert.rejects(runner.resumeDelegation(args('side-effect')));
});

test('delegation uses a real payment guard before a child side effect', async t => {
  let payments = 0;
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) {
      if ((body.messages ?? []).some(message => message.role === 'tool')) return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] });
      return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'pay', arguments: '{}' } }] } }] });
    }
    return json(res, { ...refs, outcome: 'ALLOW' });
  });
  const store = new InMemoryCheckpointStore(); const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  dispatcher.register('pay', () => { payments++; return {}; }, profile.profileHash);
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const runner = new DelegationRunner({ dispatcher, runtime, checkpointStore: store, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  const parent = { agentId: 'parent', useCase: 'research', runId: 'parent-run', sessionId: 's', purpose: 'research', subject: 's' };
  const child = { agentId: 'child', maxSteps: 3, allowedTools: ['pay'], messages: [], model: 'm', sandboxProfile: profile, profileHash: profile.profileHash };
  await store.save({ checkpointId: 'delegated', kind: 'delegation', runId: parent.runId, agentId: 'parent', approvalId: 'ap', decisionId: 'd', evidenceId: 'e', toolName: 'agent.delegate', argumentsHash: 'hash', status: 'approved', resumePayload: { kind: 'delegation', parent, child, lineage: { rootAgentId: 'parent', rootRunId: parent.runId, delegationDepth: 1 }, runId: 'child-run' } });
  const close = store.markResumed.bind(store); let failed = false;
  store.markResumed = async (...args) => { if (!failed) { failed = true; throw new Error('close failed'); } return close(...args); };
  const input = { checkpointId: 'delegated', approvalId: 'ap', workloadToken: 'parent-token', childWorkloadToken: 'child-token' };
  await assert.rejects(runner.resumeDelegation(input));
  assert.equal(payments, 0);
  assert.equal((await store.get('delegated')).status, 'resumed');
  await assert.rejects(runner.resumeDelegation(input));
  assert.equal(payments, 0);
});

test('expired approvals release sessions on inbox list and get, excluding parent delegation sessions', async () => {
  const store = new InMemoryCheckpointStore(); const released = [];
  const runtime = { dispatcher: { releaseRun: id => released.push(id) } };
  const inbox = new ApprovalInbox({ checkpointStore: store, runtime, approvalAdapter: {} });
  for (const [id, kind] of [['listed', 'tool'], ['delegation', 'delegation'], ['opened', 'tool']]) await store.save({ checkpointId: id, kind, runId: id, status: 'pending', expiresAt: new Date(0).toISOString() });
  assert.equal((await inbox.get('opened')).status, 'expired');
  assert.deepEqual(await inbox.list(), []);
  assert.deepEqual(released.sort(), ['listed', 'opened']);
});

test('denying a delegation leaves its parent session intact', async () => {
  const store = new InMemoryCheckpointStore(); const released = [];
  await store.save({ checkpointId: 'd', kind: 'delegation', runId: 'parent', toolName: 'agent.delegate', status: 'pending', approvalId: 'a' });
  const inbox = new ApprovalInbox({ checkpointStore: store, runtime: { dispatcher: { releaseRun: id => released.push(id) } }, approvalAdapter: { decide: async request => ({ ...request, accepted: true }) } });
  await inbox.decide('d', { decision: 'deny' }, { name: 'Pat' });
  assert.deepEqual(released, []);
});

test('failed approved child after its parent ends cannot retry beyond the reserved budget', async t => {
  const url = await listen(t, async (req, res) => { await read(req); json(res, { error: 'outage' }, 500); });
  const store = new InMemoryCheckpointStore(); const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const runner = new DelegationRunner({ dispatcher, runtime, checkpointStore: store, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  const parent = { agentId: 'parent', useCase: 'research', runId: 'gone', sessionId: 's', purpose: 'research', subject: 's' };
  const child = { agentId: 'child', maxSteps: 3, allowedTools: [], messages: [], model: 'm', sandboxProfile: profile, profileHash: profile.profileHash };
  await store.save({ checkpointId: 'budget', kind: 'delegation', runId: 'gone', agentId: 'parent', approvalId: 'ap', decisionId: 'd', evidenceId: 'e', toolName: 'agent.delegate', argumentsHash: 'hash', status: 'approved', resumePayload: { kind: 'delegation', parent, child, lineage: { rootAgentId: 'parent', rootRunId: 'gone', delegationDepth: 1 }, runId: 'child-run' } });
  const input = { checkpointId: 'budget', approvalId: 'ap', workloadToken: 'parent-token', childWorkloadToken: 'child-token' };
  await assert.rejects(runner.resumeDelegation(input));
  assert.equal((await store.get('budget')).status, 'resumed');
  await assert.rejects(runner.resumeDelegation(input));
});

test('E2E: a live parent with step cap 6 stays within budget after a real child model outage and retry', async t => {
  let calls = 0; let fail = true;
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) {
      calls++;
      if (fail) { fail = false; return json(res, { error: 'outage' }, 500); }
      return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] });
    }
    json(res, { ...refs, outcome: 'ALLOW' });
  });
  const store = new InMemoryCheckpointStore(); const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 6 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const runner = new DelegationRunner({ dispatcher, runtime, checkpointStore: store, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  const handle = runtime.registerRun({ context: { runId: 'live', agentId: 'parent' }, maxSteps: 6, steps: 1 });
  handle.reserveSteps(3, 'child-run');
  const parent = { agentId: 'parent', useCase: 'research', runId: 'live', sessionId: 's', purpose: 'research', subject: 's' };
  const child = { agentId: 'child', maxSteps: 3, allowedTools: [], messages: [], model: 'm', sandboxProfile: profile, profileHash: profile.profileHash };
  await store.save({ checkpointId: 'live-outage', kind: 'delegation', runId: 'live', agentId: 'parent', approvalId: 'ap', decisionId: 'd', evidenceId: 'e', toolName: 'agent.delegate', argumentsHash: 'hash', status: 'approved', resumePayload: { kind: 'delegation', parent, child, lineage: { rootAgentId: 'parent', rootRunId: 'live', delegationDepth: 1 }, runId: 'child-run', reservedSteps: 3 } });
  const input = { checkpointId: 'live-outage', approvalId: 'ap', workloadToken: 'parent-token', childWorkloadToken: 'child-token' };
  await assert.rejects(runner.resumeDelegation(input));
  assert.equal((await runner.resumeDelegation(input)).status, 'delegated');
  assert.equal(calls, 2, 'one real outage call and one real retry call were made');
  assert.equal(handle.remainingSteps, 3, 'the parent step cap of 6 minus its own step and the two real child model calls');
});

test('E2E: a child model outage retried after the parent ended also stays within the step cap', async t => {
  let calls = 0; let fail = true;
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) {
      calls++;
      if (fail) { fail = false; return json(res, { error: 'outage' }, 500); }
      return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] });
    }
    json(res, { ...refs, outcome: 'ALLOW' });
  });
  const store = new InMemoryCheckpointStore(); const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 6 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const runner = new DelegationRunner({ dispatcher, runtime, checkpointStore: store, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  const parent = { agentId: 'parent', useCase: 'research', runId: 'gone', sessionId: 's', purpose: 'research', subject: 's' };
  const child = { agentId: 'child', maxSteps: 3, allowedTools: [], messages: [], model: 'm', sandboxProfile: profile, profileHash: profile.profileHash };
  await store.save({ checkpointId: 'gone-outage', kind: 'delegation', runId: 'gone', agentId: 'parent', approvalId: 'ap', decisionId: 'd', evidenceId: 'e', toolName: 'agent.delegate', argumentsHash: 'hash', status: 'approved', resumePayload: { kind: 'delegation', parent, child, lineage: { rootAgentId: 'parent', rootRunId: 'gone', delegationDepth: 1 }, runId: 'child-run', reservedSteps: 3 } });
  const input = { checkpointId: 'gone-outage', approvalId: 'ap', workloadToken: 'parent-token', childWorkloadToken: 'child-token' };
  await assert.rejects(runner.resumeDelegation(input));
  assert.equal((await store.get('gone-outage')).status, 'resumed');
  await assert.rejects(runner.resumeDelegation(input));
  assert.equal(calls, 1, 'with no live parent to fund the retry, the closed checkpoint must not make a second model call');
});

test('recovering an interrupted delegation does not reopen its child budget', async () => {
  const store = new InMemoryCheckpointStore();
  await store.save({ checkpointId: 'interrupted', kind: 'delegation', status: 'approved', resumePayload: { reservedSteps: 3 } });
  await store.claimResuming('interrupted');
  assert.equal((await store.recoverResuming('interrupted', 0)).status, 'resumed');
});

test('denying an approved delegation refunds its live parent reservation', async () => {
  const store = new InMemoryCheckpointStore(); const dispatcher = new GovernedToolDispatcher({ proxyUrl: 'http://localhost' });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 6 }, gateway: new KognitaGatewayClient({ gatewayUrl: 'http://localhost' }), dispatcher });
  const handle = runtime.registerRun({ context: { runId: 'live', agentId: 'parent' }, maxSteps: 6, steps: 1 });
  handle.reserveSteps(3, 'child-run'); assert.equal(handle.remainingSteps, 2);
  const runner = new DelegationRunner({ dispatcher, runtime, checkpointStore: store });
  await store.save({ checkpointId: 'deny-refund', kind: 'delegation', runId: 'live', toolName: 'agent.delegate', status: 'pending', approvalId: 'a', resumePayload: { kind: 'delegation', runId: 'child-run', reservedSteps: 3 } });
  const inbox = new ApprovalInbox({ checkpointStore: store, runtime, delegationRunner: runner, approvalAdapter: { decide: async request => ({ ...request, accepted: true }) } });
  await inbox.decide('deny-refund', { decision: 'deny' }, { name: 'Pat' });
  assert.equal(handle.remainingSteps, 5);
});

test('resuming a locally expired delegation does not release the parent session', async () => {
  const store = new InMemoryCheckpointStore(); const dispatcher = new GovernedToolDispatcher({ proxyUrl: 'http://localhost' }); const released = [];
  dispatcher.releaseRun = id => released.push(id);
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: 'http://localhost' }), dispatcher, checkpointStore: store });
  await store.save({ checkpointId: 'expired-delegation', kind: 'delegation', toolName: 'agent.delegate', runId: 'parent-run', status: 'pending', expiresAt: new Date(0).toISOString() });
  await assert.rejects(runtime.resumeFromCheckpoint('expired-delegation', 'proof'), /expired/);
  assert.deepEqual(released, []);
});

test('resuming a locally expired skill checkpoint is rejected and releases its run', async () => {
  const store = new InMemoryCheckpointStore(); const dispatcher = new GovernedToolDispatcher({ proxyUrl: 'http://localhost' }); const released = [];
  dispatcher.releaseRun = id => released.push(id);
  const registry = new SkillRegistry();
  const manifest = { name: 'expiring', version: '1.0.0', instructions: 'Work', declaredTools: [], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } };
  const sha256 = computeSkillHash(manifest); registry.register({ ...manifest, sha256 });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: 'http://localhost' }), dispatcher, skillRegistry: registry, checkpointStore: store });
  await store.save({ checkpointId: 'expired-skill', runId: 'run', agentId: 'a', toolName: 'skill.activate', approvalId: 'ap', status: 'pending', expiresAt: new Date(0).toISOString(), toolArgs: { name: 'expiring', version: '1.0.0', sha256 }, resumePayload: { kind: 'skill', context: { agentId: 'a', useCase: 'research', runId: 'run' }, allowedTools: [] } });
  await assert.rejects(runtime.resumeSkill('expired-skill', 'proof', { workloadToken: 'tok' }), /expired/);
  assert.deepEqual(released, ['run']);
  assert.equal((await store.get('expired-skill')).status, 'expired');
});

test('a directly listed routine trigger checkpoint releases its session when it expires', async t => {
  const url = await listen(t, async (req, res) => { await read(req); json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'rap', expiresAt: '2099-01-01T00:00:00Z' }); });
  const store = new InMemoryCheckpointStore(); const dispatcher = new GovernedToolDispatcher({ proxyUrl: url }); const released = [];
  dispatcher.releaseRun = id => released.push(id);
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'job', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const runner = new RoutineRunner({ registry, dispatcher, runtime, checkpointStore: store, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  const otherKey = createHash('sha256').update(JSON.stringify(['job', 'other-trigger'])).digest('hex');
  await store.save({ checkpointId: 'stale-trigger', runId: 'stale-run', agentId: 'a', toolName: 'routine.trigger', approvalId: 'ap', status: 'pending', expiresAt: new Date(0).toISOString(), toolArgs: { idempotencyKey: otherKey } });
  await runner.fire({ routineId: 'job', triggerId: 'unrelated', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  assert.deepEqual(released, ['stale-run']);
  assert.equal((await store.get('stale-trigger')).status, 'expired');
});

test('resumeTrigger refuses a duplicate resume once this process already recorded the trigger as fired', async t => {
  let payments = 0;
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) {
      const tools = (body.messages ?? []).filter(message => message.role === 'tool').length;
      if (tools === 0) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'pay', arguments: '{}' } }] } }] });
      return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] });
    }
    if (body.toolName === 'routine.trigger') return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'rap' });
    json(res, { ...refs, outcome: 'ALLOW' });
  });
  const store = new InMemoryCheckpointStore();
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url }); dispatcher.register('pay', () => { payments++; return { paid: true }; }, 'p');
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'pay', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 2, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const adapter = { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) };
  const runner = new RoutineRunner({ registry, dispatcher, runtime, checkpointStore: store, approvalAdapter: adapter });
  const pending = await runner.fire({ routineId: 'pay', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  const original = await store.get(pending.checkpointId);
  assert.equal((await runner.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' })).status, 'fired');
  assert.equal(payments, 1);
  // A replayed approval decision (e.g. after a crashed status write) can hand resumeTrigger the same
  // checkpoint again while this process still remembers, in memory, that the trigger already fired.
  store.items[pending.checkpointId] = { ...store.items[pending.checkpointId], status: 'approved', toolArgs: original.toolArgs, resumePayload: original.resumePayload };
  await assert.rejects(runner.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' }), /already ran/);
  assert.equal(payments, 1);
});

test('resumeTrigger refuses a duplicate resume when the dedup store already recorded the tool as run', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'resume-claim-')); t.after(() => rm(dir, { recursive: true, force: true }));
  let payments = 0;
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) {
      const tools = (body.messages ?? []).filter(message => message.role === 'tool').length;
      if (tools === 0) return json(res, { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'pay', arguments: '{}' } }] } }] });
      return json(res, { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] });
    }
    if (body.toolName === 'routine.trigger') return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'rap' });
    json(res, { ...refs, outcome: 'ALLOW' });
  });
  const store = new InMemoryCheckpointStore();
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url }); dispatcher.register('pay', () => { payments++; return { paid: true }; }, 'p');
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'pay', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 2, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const adapter = { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) };
  const dedupFilePath = join(dir, 'dedup.json');
  const runnerA = new RoutineRunner({ registry, dispatcher, runtime, checkpointStore: store, dedupFilePath, approvalAdapter: adapter });
  const pending = await runnerA.fire({ routineId: 'pay', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  const original = await store.get(pending.checkpointId);
  assert.equal((await runnerA.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' })).status, 'fired');
  assert.equal(payments, 1);
  // A fresh process (its own in-memory #firings is empty) must still defer to the dedup store, which
  // already shows the payment tool ran for this idempotency key.
  store.items[pending.checkpointId] = { ...store.items[pending.checkpointId], status: 'approved', toolArgs: original.toolArgs, resumePayload: original.resumePayload };
  const runnerB = new RoutineRunner({ registry, dispatcher, runtime, checkpointStore: store, dedupFilePath, approvalAdapter: adapter });
  await assert.rejects(runnerB.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' }), /already ran/);
  assert.equal(payments, 1);
});

for (const payOutcome of ['ALLOW', 'HUMAN_APPROVAL']) test(`one skill approval is used once after a crash and recovery (pay ${payOutcome})`, async t => {
  let payments = 0; let approvals = 0; let crash = true;
  const url = await listen(t, async (req, res) => {
    const body = await read(req);
    if (req.url.includes('/chat/')) return json(res, { ...refs, choices: [{ message: (body.messages ?? []).some(message => message.role === 'tool') ? { role: 'assistant', content: 'done' } : { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'pay', arguments: '{}' } }] } }] });
    if (body.toolName === 'skill.activate') return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'skill-ap' });
    if (payOutcome === 'HUMAN_APPROVAL') return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: `pay-${++approvals}` });
    json(res, { ...refs, outcome: 'ALLOW' });
  });
  const store = new InMemoryCheckpointStore(); const registry = new SkillRegistry();
  const manifest = { name: 'payer', version: '1.0.0', instructions: 'Pay', declaredTools: ['pay'], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } };
  const sha256 = computeSkillHash(manifest); registry.register({ ...manifest, sha256 });
  let stopped; const crashed = new Promise(resolve => { stopped = resolve; });
  const hang = () => { crash = false; stopped(); return new Promise(() => {}); };
  // Each call builds a fresh runtime, as a restarted process would.
  const start = () => {
    const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
    dispatcher.register('pay', () => { payments++; return crash ? hang() : { paid: true }; }, profile.profileHash);
    return new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher, skillRegistry: registry, checkpointStore: store, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  };
  const { checkpointId } = await start().run({ messages: [], model: 'm', workloadToken: 'tok', purpose: 'research', skill: { name: 'payer', version: '1.0.0', sha256 }, profileHash: profile.profileHash });
  const save = store.save.bind(store);
  if (payOutcome === 'HUMAN_APPROVAL') store.save = async record => { await save(record); return crash ? hang() : record; };
  start().resumeSkill(checkpointId, 'proof', { workloadToken: 'tok' }).catch(() => {});
  await crashed;
  await store.recoverResuming(checkpointId, 0).catch(() => {});
  await start().resumeSkill(checkpointId, 'proof', { workloadToken: 'tok' }).catch(() => {});
  assert.equal(payments, payOutcome === 'ALLOW' ? 1 : 0);
  assert.equal(approvals, payOutcome === 'ALLOW' ? 0 : 1);
  assert.equal((await store.listPending()).length, payOutcome === 'ALLOW' ? 0 : 1);
});
