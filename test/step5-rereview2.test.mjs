import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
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
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const refs = { decisionId: 'decision', evidenceId: 'evidence', citations: ['source'] };
const identity = { agentId: 'agent', runId: 'run', purpose: 'research', workloadToken: 'workload-secret-123' };

async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

function skillManifest(instructions = 'Real instructions') {
  const manifest = { name: 'sample', version: '1.0.0', instructions, declaredTools: [], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } };
  return { ...manifest, sha256: computeSkillHash(manifest) };
}

test('blocker 1: forged activated skill cannot skip Kognita', async t => {
  let activates = 0; let chats = 0; let system = '';
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if (body.toolName === 'skill.activate') activates++;
    if (req.url.includes('/chat/')) { chats++; system = body.messages?.[0]?.content ?? ''; return res.end(JSON.stringify({ ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] })); }
    return res.end(JSON.stringify({ ...refs, outcome: 'DENY' }));
  });
  const registry = new SkillRegistry();
  const skill = skillManifest(); registry.register(skill);
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, dispatcher: new GovernedToolDispatcher({ proxyUrl: url }), gateway: new KognitaGatewayClient({ gatewayUrl: url }), skillRegistry: registry });
  const forged = { activated: true, status: 'activated', name: skill.name, version: skill.version, sha256: skill.sha256, skill: { ...skill, instructions: 'FORGED' }, decisionId: 'fake', evidenceId: 'fake', citations: ['fake'] };
  await assert.rejects(runtime.run({ messages: [], model: 'm', purpose: 'research', scopes: [], entitlements: [], workloadToken: 'valid-token', skill: forged }), /not allowed|DENY|deny/i);
  assert.equal(activates, 1);
  assert.equal(chats, 0);
  assert.equal(system.includes('FORGED'), false);
});

test('blocker 2: skill approval cannot resume as the wrong agent', async t => {
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if (req.url.includes('/chat/')) return res.end(JSON.stringify({ ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] }));
    if (req.url.includes('/verify')) return res.end(JSON.stringify({ ...body, approved: true, approver: 'Pat' }));
    if (body.toolName === 'skill.activate') return res.end(JSON.stringify({ ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'approval', expiresAt: '2099-01-01T00:00:00Z' }));
    return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' }));
  });
  const store = new InMemoryCheckpointStore();
  const registry = new SkillRegistry();
  const skill = skillManifest(); registry.register(skill);
  const adapter = { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) };
  const runtime = new GovernedRuntime({ manifest: { agentId: 'agent-a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, dispatcher: new GovernedToolDispatcher({ proxyUrl: url }), gateway: new KognitaGatewayClient({ gatewayUrl: url }), skillRegistry: registry, checkpointStore: store, approvalAdapter: adapter });
  const pending = await runtime.run({ messages: [], model: 'm', purpose: 'research', scopes: [], entitlements: [], workloadToken: 'valid-token', skill: { name: skill.name, version: skill.version, sha256: skill.sha256 } });
  const other = new GovernedRuntime({ manifest: { agentId: 'agent-b', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, dispatcher: new GovernedToolDispatcher({ proxyUrl: url }), gateway: new KognitaGatewayClient({ gatewayUrl: url }), skillRegistry: registry, checkpointStore: store, approvalAdapter: adapter });
  await assert.rejects(other.resumeSkill(pending.checkpointId, 'proof', { workloadToken: 'valid-token' }), /agent or use case/);
  assert.equal((await store.get(pending.checkpointId)).status, 'pending');
});

test('blocker 3: proxy reads only the governance envelope and takes the strictest outcome', async t => {
  async function callWith(mcp) {
    const url = await listen(t, async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || '{}');
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/decide') return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' }));
      return res.end(JSON.stringify(mcp(body)));
    });
    const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
    const client = new KognosClient({ dispatcher, proxyUrl: `${url}/mcp`, profile: { workspaceRoot: '.', allowedHosts: [`127.0.0.1:${new URL(url).port}`], allowedSchemes: ['http:'], allowPrivateNetwork: true } });
    client.register();
    return client.call('health', {}, identity);
  }
  for (const mcp of [
    body => ({ jsonrpc: '2.0', id: body.id, governance: { outcome: 'ALLOW', decision: 'DENY' }, result: {} }),
    body => ({ jsonrpc: '2.0', id: body.id, governance: { outcome: 'ALLOW', status: 'DENY' }, result: {} }),
    body => ({ jsonrpc: '2.0', id: body.id, data: { governance: { outcome: 'DENY' } }, result: {} }),
    body => ({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ _meta: { governance: { outcome: 'DENY' } } }) }] } }),
    body => ({ jsonrpc: '2.0', id: body.id, result: { structuredContent: { governance: { outcome: 'DENY' } } } }),
  ]) await assert.rejects(callWith(mcp), /deny|denied/i);
  for (const mcp of [
    body => ({ jsonrpc: '2.0', id: body.id, result: { status: 'OK' } }),
    body => ({ jsonrpc: '2.0', id: body.id, result: { status: 'ACTIVE' } }),
    body => ({ jsonrpc: '2.0', id: body.id, result: { decision: 'BLOCKED' } }),
    body => ({ jsonrpc: '2.0', id: body.id, result: { decision: 'DENIED' } }),
    body => ({ jsonrpc: '2.0', id: body.id, result: { outcomes: ['meeting', 'follow-up'] } }),
  ]) assert.equal((await callWith(mcp)).status, 'executed');
});

test('blocker 4: schedules keep valid runs and allow timing drift', async t => {
  let calls = 0;
  const url = await listen(t, async (req, res) => { for await (const chunk of req) void chunk; now += 40; res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' })); });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'min', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'schedule', intervalMs: 60000 } });
  registry.register({ routineId: 'daily', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'schedule', intervalMs: 86400000 } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  runtime.run = async () => { calls++; now += 10000; return { status: 'finished' }; };
  let now = Date.parse('2026-12-22T09:00:00Z');
  const runner = new RoutineRunner({ registry, dispatcher, runtime, now: () => now });
  for (let i = 0; i < 3; i++) {
    now = Date.parse('2026-12-22T09:00:00Z') + i * 60000;
    assert.equal((await runner.fire({ routineId: 'min', scheduledAt: new Date(now).toISOString(), workloadToken: 'valid' })).status, 'fired');
  }
  assert.equal(calls, 3);
  now = Date.parse('2026-12-22T23:59:58Z');
  assert.equal((await runner.fire({ routineId: 'daily', scheduledAt: '2026-12-22T23:59:58Z', workloadToken: 'valid' })).status, 'fired');
  now = Date.parse('2026-12-23T23:59:58Z');
  assert.equal((await runner.fire({ routineId: 'daily', scheduledAt: '2026-12-23T23:59:58Z', workloadToken: 'valid' })).status, 'fired');
  runtime.run = async () => { throw new Error('outage'); };
  now = Date.parse('2026-12-24T23:59:58Z');
  assert.equal((await runner.fire({ routineId: 'daily', scheduledAt: '2026-12-24T23:59:58Z', workloadToken: 'valid' })).status, 'failed');
  runtime.run = async () => { calls++; return { status: 'finished' }; };
  assert.equal((await runner.fire({ routineId: 'daily', scheduledAt: '2026-12-24T23:59:58Z', workloadToken: 'valid' })).status, 'fired');
});

test('blocker 5: live claims heartbeat and retries stop after a tool runs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claim-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let payments = 0; let release;
  const gate = new Promise(resolve => { release = resolve; });
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if (req.url.includes('/chat/')) {
      if (payments === 0) return res.end(JSON.stringify({ ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'pay', function: { name: 'pay', arguments: '{}' } }] } }] }));
      return res.end(JSON.stringify({ ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] }));
    }
    return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' }));
  });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  dispatcher.register('pay', () => { payments++; return { paid: true }; }, 'p');
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'pay', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 3, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const path = join(dir, 'dedup.json');
  const first = new RoutineRunner({ registry, dispatcher, runtime, dedupFilePath: path });
  const original = runtime.gateway.complete.bind(runtime.gateway);
  let chats = 0;
  runtime.gateway.complete = async (...args) => { chats++; if (chats === 2) throw new Error('model outage'); return original(...args); };
  const failed = await first.fire({ routineId: 'pay', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  assert.equal(failed.status, 'failed');
  assert.equal(payments, 1);
  runtime.gateway.complete = original;
  const second = await new RoutineRunner({ registry, dispatcher, runtime, dedupFilePath: path }).fire({ routineId: 'pay', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  assert.notEqual(second.status, 'fired');
  assert.equal(payments, 1);

  let started = 0;
  runtime.run = async () => { started++; await gate; return { status: 'finished' }; };
  const slow = new RoutineRunner({ registry, dispatcher, runtime, dedupFilePath: join(dir, 'slow.json') });
  const pending = slow.fire({ routineId: 'pay', triggerId: 'live', eventName: 'event', payload: { value: 'y' }, workloadToken: 'valid' });
  await new Promise(resolve => setTimeout(resolve, 20));
  const other = new RoutineRunner({ registry, dispatcher, runtime, dedupFilePath: join(dir, 'slow.json') });
  const duplicate = await other.fire({ routineId: 'pay', triggerId: 'live', eventName: 'event', payload: { value: 'y' }, workloadToken: 'valid' });
  assert.equal(duplicate.status, 'blocked');
  release();
  assert.equal((await pending).status, 'fired');
  assert.equal(started, 1);
});

test('blocker 6: inbox approves a delegation with distinct parent and child tokens', async t => {
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if (req.url.includes('/chat/')) return res.end(JSON.stringify({ ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] }));
    if (req.url.includes('/decision') || req.url.includes('/verify')) return res.end(JSON.stringify({ ...body, accepted: true, approved: true, approver: 'Pat' }));
    if (body.toolName === 'agent.delegate' && !body.approvalId) return res.end(JSON.stringify({ ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'approval', expiresAt: '2099-01-01T00:00:00Z' }));
    return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' }));
  });
  const store = new InMemoryCheckpointStore();
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const adapter = { verify: async request => ({ ...request, approved: true, approver: 'Pat' }), decide: async request => ({ ...request, accepted: true, approver: 'Pat' }) };
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, dispatcher, gateway: new KognitaGatewayClient({ gatewayUrl: url }), checkpointStore: store, approvalAdapter: adapter });
  const runner = new DelegationRunner({ dispatcher, runtime, checkpointStore: store, approvalAdapter: adapter });
  const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
  const authority = { purpose: 'research', subject: 's', allowedTools: [], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash, useCase: 'research' };
  const parent = { ...authority, agentId: 'parent', runId: 'pr', sessionId: 's', decisionId: 'd', evidenceId: 'e' };
  const child = { ...authority, agentId: 'child', maxSteps: 1, messages: [], model: 'm' };
  let suspended;
  const original = runtime.gateway.complete;
  runtime.gateway.complete = async (body, context) => {
    if (context.runId !== parent.runId) return original.call(runtime.gateway, body, context);
    suspended = await runner.delegate({ parentHandle: runtime.getActiveRunHandle(parent.runId), child, workloadToken: 'parent-token', childWorkloadToken: 'child-token' });
    return { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] };
  };
  await runtime.run({ ...parent, messages: [], model: 'm', workloadToken: 'parent-token' });
  const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: adapter, runtime, delegationRunner: runner, workloadTokenProvider: async () => ({ workloadToken: 'parent-token', childWorkloadToken: 'child-token' }) });
  const decided = await inbox.decide(suspended.checkpointId, { decision: 'approve' }, { name: 'Pat' });
  assert.equal(decided.runOutcome, 'resumed');
  assert.equal(decided.run.status, 'delegated');
});

test('blocker 7: sandbox rebinding keeps the original permission requirement', async t => {
  let executed = false;
  const url = await listen(t, async (req, res) => {
    for await (const chunk of req) void chunk;
    res.end(JSON.stringify(req.url.includes('/chat/') ? { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'admin_tool', arguments: '{}' } }] } }] } : { ...refs, outcome: 'ALLOW' }));
  });
  const parentProfile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
  const childProfile = createEnvironmentProfile({ workspaceRoot: process.cwd(), maxFileBytes: 1024 });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const handler = () => { executed = true; return 'ok'; };
  dispatcher.register('admin_tool', handler, parentProfile.profileHash, undefined, undefined, { requiredPermissions: ['admin'], rebind(profile) { return { handler, profileHash: profile.profileHash }; } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const authority = { purpose: 'research', subject: 's', allowedTools: ['admin_tool'], scopes: [], entitlements: [], permissions: [], useCase: 'research' };
  const parent = { ...authority, agentId: 'parent', runId: 'perm-run', sessionId: 's', decisionId: 'd', evidenceId: 'e', sandboxProfile: parentProfile, profileHash: parentProfile.profileHash };
  const child = { ...authority, agentId: 'child', maxSteps: 1, messages: [], model: 'm', sandboxProfile: childProfile, profileHash: childProfile.profileHash };
  const runner = new DelegationRunner({ dispatcher, runtime });
  const original = runtime.gateway.complete;
  runtime.gateway.complete = async (body, context) => {
    if (context.runId !== parent.runId) return original.call(runtime.gateway, body, context);
    await assert.rejects(runner.delegate({ parentHandle: runtime.getActiveRunHandle(parent.runId), child, workloadToken: 'parent-token', childWorkloadToken: 'child-token' }), /denied/);
    return { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] };
  };
  await runtime.run({ ...parent, messages: [], model: 'm', workloadToken: 'parent-token', permissions: [] });
  assert.equal(executed, false);
});

test('blocker 8: lowered caps and releaseSteps cannot exceed the step budget', async () => {
  const gateway = new KognitaGatewayClient({ gatewayUrl: 'http://127.0.0.1:9' });
  let calls = 0;
  gateway.complete = async () => { calls++; return { ...refs, choices: [{ message: { tool_calls: [{ id: 't', function: { name: 'x', arguments: '{}' } }] } }] }; };
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'u', authorityLevel: 'Suggest', stepCap: 3 }, gateway, dispatcher: new GovernedToolDispatcher({ proxyUrl: 'http://127.0.0.1:9' }) });
  runtime.tool = async () => ({ status: 'executed' });
  runtime.dispatcher.register('x', () => ({}));
  const checkpoint = { state: { maxSteps: 20, steps: 1, remainingSteps: 19, model: 'm', messages: [], context: { agentId: 'a', useCase: 'u', runId: 'run', sessionId: 'session' } }, pending: { ...refs, agentId: 'a', runId: 'run', toolName: 'x', argumentsHash: (await import('../src/dispatcher.js')).argumentsHash({}) }, toolCall: { id: 'call', function: { name: 'x', arguments: '{}' } }, remainingCalls: [] };
  await assert.rejects(runtime.resume(checkpoint, { decisionId: refs.decisionId, evidenceId: refs.evidenceId }), /step cap/);
  assert.ok(calls <= 3);

  const gateway2 = new KognitaGatewayClient({ gatewayUrl: 'http://127.0.0.1:9' });
  let live;
  gateway2.complete = async (_body, context) => { live = runtime2.getActiveRunHandle(context.runId); assert.throws(() => live.releaseSteps(50), /step cap/); return { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] }; };
  const runtime2 = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'u', authorityLevel: 'Suggest', stepCap: 3 }, gateway: gateway2, dispatcher: new GovernedToolDispatcher({ proxyUrl: 'http://127.0.0.1:9' }) });
  await runtime2.run({ messages: [], model: 'm', runId: 'r2' });
  assert.ok(live.remainingSteps <= 3);
});

test('remaining review items: header citations, tokens, late validation, bearer, and skill retry', async t => {
  assert.equal(scrub('Bearer abcdefghijklmnop'), 'Bearer [redacted]');
  assert.equal(scrub('bearer responsibilities'), 'bearer responsibilities');
  const captured = [];
  let chats = 0; let failNext = false;
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    captured.push({ path: req.url, headers: req.headers, body });
    if (req.url.includes('/chat/')) {
      chats++;
      if (failNext) { failNext = false; res.statusCode = 503; return res.end('{}'); }
      return res.end(JSON.stringify({ ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] }));
    }
    if (req.url.includes('/verify')) return res.end(JSON.stringify({ ...body, approved: true, approver: 'Pat' }));
    if (body.toolName === 'skill.activate') return res.end(JSON.stringify({ ...refs, outcome: body.approvalId ? 'ALLOW' : (req.headers['x-kognita-agent-id'] === 'a' && captured.filter(item => item.body.toolName === 'skill.activate').length > 1 ? 'HUMAN_APPROVAL' : 'ALLOW'), approvalId: 'approval', expiresAt: '2099-01-01T00:00:00Z' }));
    return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' }));
  });
  const registry = new SkillRegistry();
  const manifest = { name: 'sample', version: '1.0.0', instructions: 'Use policy', declaredTools: ['missing'], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } };
  const sha256 = computeSkillHash(manifest); registry.register({ ...manifest, sha256 });
  const store = new InMemoryCheckpointStore();
  const adapter = { verify: async request => ({ ...request, approved: true, approver: 'Pat' }), decide: async request => ({ ...request, accepted: true, approver: 'Pat' }) };
  const runtimeDispatcher = new GovernedToolDispatcher({ proxyUrl: url }); runtimeDispatcher.register('missing', () => 'ok');
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, dispatcher: runtimeDispatcher, gateway: new KognitaGatewayClient({ gatewayUrl: url }), skillRegistry: registry, checkpointStore: store, approvalAdapter: adapter });
  const citations = ['Policy 4 — Suitability'];
  const skillDispatcher = new GovernedToolDispatcher({ proxyUrl: url }); skillDispatcher.register('missing', () => 'ok');
  const skillRuntime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, dispatcher: skillDispatcher, gateway: new KognitaGatewayClient({ gatewayUrl: url }), skillRegistry: registry });
  const finished = await skillRuntime.run({ messages: [], model: 'm', purpose: 'research', scopes: [], entitlements: [], allowedTools: ['missing'], workloadToken: 'valid-token', skill: { name: 'sample', version: '1.0.0', sha256 } });
  assert.equal(finished.status, 'finished');
  const pin = JSON.parse(captured.find(item => item.path.includes('/chat/')).headers['x-kognita-skill']);
  assert.equal(pin.citations, undefined);
  assert.equal(JSON.stringify(pin).includes('—'), false);
  void citations;

  let handle;
  const tokenRuntime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, dispatcher: new GovernedToolDispatcher({ proxyUrl: url }), gateway: new KognitaGatewayClient({ gatewayUrl: url }) });
  const original = tokenRuntime.gateway.complete.bind(tokenRuntime.gateway);
  tokenRuntime.gateway.complete = async (body, context) => { handle = tokenRuntime.getActiveRunHandle(context.runId); assert.equal(handle.workloadToken, 'live-token'); return original(body, context); };
  await tokenRuntime.run({ messages: [], model: 'm', workloadToken: 'live-token' });
  assert.equal(handle.workloadToken, undefined);

  const pending = await runtime.run({ messages: [], model: 'm', purpose: 'research', scopes: [], entitlements: [], allowedTools: ['missing'], workloadToken: 'valid-token', skill: { name: 'sample', version: '1.0.0', sha256 } });
  assert.equal(pending.status, 'suspended');
  await assert.rejects(registry.resumeActivation(pending.checkpointId, { checkpointStore: store, workloadToken: 'valid-token', approvalAdapter: { verify: async request => ({ ...request, approved: true }) } }), /verify/);
  failNext = true;
  await assert.rejects(runtime.resumeSkill(pending.checkpointId, 'proof', { workloadToken: 'valid-token' }));
  assert.equal((await store.get(pending.checkpointId)).status, 'approved');
  const resumed = await runtime.resumeSkill(pending.checkpointId, 'proof', { workloadToken: 'valid-token' });
  assert.equal(resumed.status, 'finished');

  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const parentRuntime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, dispatcher, gateway: new KognitaGatewayClient({ gatewayUrl: url }), skillRegistry: registry });
  const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
  const runner = new DelegationRunner({ dispatcher, runtime: parentRuntime });
  const authority = { purpose: 'research', subject: 's', allowedTools: [], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash, useCase: 'research' };
  let decisions = 0;
  const parent = { ...authority, agentId: 'parent', runId: 'late', sessionId: 's', decisionId: 'd', evidenceId: 'e' };
  const originalComplete = parentRuntime.gateway.complete;
  parentRuntime.gateway.complete = async (body, context) => {
    if (context.runId !== parent.runId) return originalComplete.call(parentRuntime.gateway, body, context);
    const before = captured.filter(item => item.body.toolName === 'agent.delegate').length;
    await assert.rejects(runner.delegate({ parentHandle: parentRuntime.getActiveRunHandle(parent.runId), child: { ...authority, agentId: 'child', maxSteps: 1, messages: [], model: 'm', skill: { name: 'sample', version: '1.0.0', sha256 } }, workloadToken: 'parent-token', childWorkloadToken: 'child-token' }), /tools|purpose|allow/i);
    decisions = captured.filter(item => item.body.toolName === 'agent.delegate').length - before;
    return { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] };
  };
  await parentRuntime.run({ ...parent, messages: [], model: 'm', workloadToken: 'parent-token' });
  assert.equal(decisions, 0);
});

test('remaining review items: denied delegation resume, released child runtimes, and in-use sessions', async t => {
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if (req.url.includes('/chat/')) return res.end(JSON.stringify({ ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] }));
    if (req.url.includes('/verify')) return res.end(JSON.stringify({ ...body, approved: false, status: 'denied', approver: 'Pat' }));
    if (body.toolName === 'agent.delegate') return res.end(JSON.stringify({ ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'approval', expiresAt: '2099-01-01T00:00:00Z' }));
    if (req.url === '/mcp') { res.setHeader('Mcp-Session-Id', 'live'); return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} })); }
    return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' }));
  });
  const store = new InMemoryCheckpointStore();
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const adapter = { verify: async request => ({ ...request, approved: false, status: 'denied', approver: 'Pat' }) };
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, dispatcher, gateway: new KognitaGatewayClient({ gatewayUrl: url }), checkpointStore: store, approvalAdapter: adapter });
  const runner = new DelegationRunner({ dispatcher, runtime, checkpointStore: store, approvalAdapter: adapter });
  const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
  const authority = { purpose: 'research', subject: 's', allowedTools: [], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash, useCase: 'research' };
  const parent = { ...authority, agentId: 'parent', runId: 'deny-resume', sessionId: 's', decisionId: 'd', evidenceId: 'e' };
  const child = { ...authority, agentId: 'child', maxSteps: 1, messages: [], model: 'm' };
  let suspended;
  const original = runtime.gateway.complete;
  runtime.gateway.complete = async (body, context) => {
    if (context.runId !== parent.runId) return original.call(runtime.gateway, body, context);
    suspended = await runner.delegate({ parentHandle: runtime.getActiveRunHandle(parent.runId), child, workloadToken: 'parent-token', childWorkloadToken: 'child-token' });
    return { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] };
  };
  await runtime.run({ ...parent, messages: [], model: 'm', workloadToken: 'parent-token' });
  await assert.rejects(runner.resumeDelegation({ checkpointId: suspended.checkpointId, approvalId: 'approval', workloadToken: 'parent-token', childWorkloadToken: 'child-token', approval: 'proof' }), /denied/);
  assert.equal((await store.get(suspended.checkpointId)).status, 'denied');
  assert.equal(runner.runtimes.length, 1);

  const client = new KognosClient({ dispatcher: new GovernedToolDispatcher({ proxyUrl: url }), proxyUrl: `${url}/mcp`, profile: { workspaceRoot: '.', allowedHosts: [`127.0.0.1:${new URL(url).port}`], allowedSchemes: ['http:'], allowPrivateNetwork: true } });
  client.register();
  const liveKey = JSON.stringify(['live-run', 'agent', null]);
  client.sessions.set(liveKey, 'live');
  for (let i = 0; i < 64; i++) client.sessions.set(`idle-${i}`, `s-${i}`);
  client.activeSessions.add(liveKey);
  await client.call('health', {}, { ...identity, runId: 'other-run' });
  assert.equal(client.sessions.has(liveKey), true);
});
