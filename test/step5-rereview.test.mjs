import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GovernedRuntime } from '../src/runtime.js';
import { GovernedToolDispatcher, argumentsHash } from '../src/dispatcher.js';
import { KognitaGatewayClient } from '../src/gateway.js';
import { DelegationRunner } from '../src/delegation.js';
import { SkillRegistry, computeSkillHash } from '../src/skills.js';
import { RoutineRegistry, RoutineRunner } from '../src/routines.js';
import { InMemoryCheckpointStore } from '../src/checkpoints.js';
import { createEnvironmentProfile } from '../src/sandbox.js';
import { KognosClient, registerKognosTools } from '../src/kognos.js';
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
async function gatewayForParent(runtime, parent, action, token = 'parent-token') {
  const original = runtime.gateway.complete;
  runtime.gateway.complete = async (body, context) => {
    if (context.runId !== parent.runId) return original.call(runtime.gateway, body, context);
    await action(runtime.getActiveRunHandle(parent.runId));
    return { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] };
  };
  try { await runtime.run({ ...parent, messages: [], model: 'm', workloadToken: token }); }
  finally { runtime.gateway.complete = original; }
}

test('must-fix 1: approved get_context_pack resumes after purpose normalisation', async t => {
  let chats = 0;
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    res.setHeader('content-type', 'application/json');
    if (req.url === '/mcp') return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { text: 'ok' } }));
    if (req.url.includes('/chat/')) return res.end(JSON.stringify({ governance: refs, choices: [{ message: ++chats === 1 ? { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'get_context_pack', arguments: '{}' } }] } : { role: 'assistant', content: 'done' } }] }));
    if (!body.approval) return res.end(JSON.stringify({ ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'approval' }));
    return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW', approval: { approved: true, approver: 'Pat', decisionId: refs.decisionId, evidenceId: refs.evidenceId, runId: body.runId, agentId: body.agentId, toolName: body.toolName, argumentsHash: body.argumentsHash } }));
  });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  registerKognosTools(dispatcher, { proxyUrl: `${url}/mcp`, profile: { workspaceRoot: process.cwd(), allowedHosts: [`127.0.0.1:${new URL(url).port}`], allowedSchemes: ['http:'], allowPrivateNetwork: true } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'agent', useCase: 'research', authorityLevel: 'Act with approval', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const pending = await runtime.run({ model: 'm', messages: [], ...identity });
  assert.equal(pending.status, 'suspended');
  assert.equal(pending.checkpoint.pending.argumentsHash, argumentsHash({ purpose: identity.purpose }));
  const resumed = await runtime.resume(pending.checkpoint, { decisionId: pending.decisionId, evidenceId: pending.evidenceId, approval: { approved: true, approver: 'Pat', decisionId: pending.decisionId, evidenceId: pending.evidenceId, runId: identity.runId, agentId: identity.agentId, toolName: 'get_context_pack', argumentsHash: pending.checkpoint.pending.argumentsHash } }, { workloadToken: identity.workloadToken });
  assert.equal(resumed.status, 'finished');
});

test('must-fix 2: proxy outcomes fail closed without treating ordinary content as governance', async t => {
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
    body => ({ jsonrpc: '2.0', id: body.id, governance: { outcome: 'DENY' }, result: {} }),
    body => ({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ governance: { outcome: 'DENY' } }) }] } }),
    body => ({ jsonrpc: '2.0', id: body.id, governance: { outcomes: ['ALLOW', 'DENY'] }, result: {} }),
    body => ({ jsonrpc: '2.0', id: body.id, governance: 'DENY', result: {} }),
    body => ({ jsonrpc: '2.0', id: body.id, result: { _meta: { governance: { outcome: 'DENY' } } } }),
    body => ({ jsonrpc: '2.0', id: body.id, governance: { outcome: 'ALLOW', decision: 'DENY' }, result: {} }),
  ]) await assert.rejects(callWith(mcp), /deny|denied/i);
  const ordinary = await callWith(body => ({ jsonrpc: '2.0', id: body.id, result: { status: 'BLOCKED', content: [{ type: 'text', text: JSON.stringify({ decision: 'Approved by investment committee' }) }] } }));
  assert.equal(ordinary.status, 'executed');
});

test('must-fix 3: skill and delegation approvals complete through the inbox', async t => {
  let chats = 0; const decisions = [];
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    decisions.push({ url: req.url, body });
    if (req.url.includes('/chat/')) { chats++; return res.end(JSON.stringify({ ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] })); }
    if (req.url.includes('/decision') || req.url.includes('/verify')) return res.end(JSON.stringify({ ...body, accepted: true, approved: true, approver: 'Pat' }));
    if ((body.toolName === 'skill.activate' || body.toolName === 'agent.delegate') && !body.approvalId) return res.end(JSON.stringify({ ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'approval', expiresAt: '2099-01-01T00:00:00Z' }));
    return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW', approvalId: body.approvalId }));
  });
  const store = new InMemoryCheckpointStore();
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new SkillRegistry();
  const manifest = { name: 'sample', version: '1.0.0', instructions: 'Do work', declaredTools: [], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } };
  const sha256 = computeSkillHash(manifest); registry.register({ ...manifest, sha256 });
  const adapter = { verify: async request => ({ ...request, approved: true, approver: 'Pat' }), decide: async request => ({ ...request, accepted: true, approver: 'Pat' }) };
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, dispatcher, gateway: new KognitaGatewayClient({ gatewayUrl: url }), skillRegistry: registry, checkpointStore: store, approvalAdapter: adapter });
  const pending = await runtime.run({ messages: [], model: 'm', workloadToken: 'valid-token', purpose: 'research', scopes: [], entitlements: [], skill: { name: 'sample', version: '1.0.0', sha256 } });
  assert.equal(pending.status, 'suspended');
  const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: adapter, runtime, workloadTokenProvider: async () => 'valid-token' });
  const skillResume = await inbox.decide(pending.checkpointId, { decision: 'approve' }, { name: 'Pat' });
  assert.equal(skillResume.runOutcome, 'resumed');
  assert.equal(skillResume.run.status, 'finished');
  assert.equal(chats, 1);

  const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
  const runner = new DelegationRunner({ dispatcher, runtime, checkpointStore: store, approvalAdapter: adapter });
  const authority = { purpose: 'research', subject: 's', allowedTools: [], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash, principalId: 'p', location: 'here', useCase: 'research' };
  const parent = { ...authority, agentId: 'parent', runId: 'pr', sessionId: 's', decisionId: 'd', evidenceId: 'e' };
  const child = { ...authority, agentId: 'child', maxSteps: 1, messages: [], model: 'm' };
  let suspended;
  await gatewayForParent(runtime, parent, async handle => { suspended = await runner.delegate({ parentHandle: handle, child, workloadToken: 'parent-token', childWorkloadToken: 'child-token' }); });
  const record = await store.get(suspended.checkpointId);
  assert.equal(record.agentId, 'parent'); assert.equal(record.toolName, 'agent.delegate');
  const first = decisions.find(item => item.body.toolName === 'agent.delegate');
  assert.equal(first.body.principalId, 'p'); assert.equal(first.body.location, 'here');
  const delegationInbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: adapter, runtime, delegationRunner: runner, workloadTokenProvider: async () => ({ workloadToken: 'parent-token', childWorkloadToken: 'child-token' }) });
  const resumed = await delegationInbox.decide(suspended.checkpointId, { decision: 'approve' }, { name: 'Pat' });
  assert.equal(resumed.runOutcome, 'resumed');
  assert.equal(resumed.run.status, 'delegated');
  const resumeDecision = decisions.filter(item => item.body.toolName === 'agent.delegate');
  assert.equal(resumeDecision.length, 1);
  await assert.rejects(runner.resumeDelegation({ checkpointId: suspended.checkpointId, approvalId: 'approval', workloadToken: 'parent-token', childWorkloadToken: 'child-token', approval: 'proof' }), /pending/);
});

test('must-fix 4: approved routine cannot run a changed definition', async t => {
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if (req.url.includes('/chat/')) return res.end(JSON.stringify({ ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] }));
    if (req.url.includes('/verify')) return res.end(JSON.stringify({ ...body, approved: true, approver: 'Pat' }));
    if (body.toolName === 'routine.trigger') return res.end(JSON.stringify({ ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'rap', expiresAt: '2099-01-01T00:00:00Z' }));
    return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' }));
  });
  const store = new InMemoryCheckpointStore();
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'job', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'safe-model', messages: [{ role: 'user', content: 'read-only summary' }], scopes: ['read'], entitlements: [], trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const runner = new RoutineRunner({ registry, dispatcher, runtime, checkpointStore: store, approvalAdapter: { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) } });
  const pending = await runner.fire({ routineId: 'job', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  const record = await store.get(pending.checkpointId);
  assert.equal(record.toolArgs.model, 'safe-model');
  assert.ok(record.toolArgs.routineHash);
  registry.resolve = () => ({ routineId: 'job', purpose: 'research', subject: 's', agentId: 'a', useCase: 'research', profileHash: 'p', maxSteps: 1, model: 'other-model', messages: [{ role: 'user', content: 'send payments' }], scopes: ['admin'], entitlements: [], trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  await assert.rejects(runner.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' }), /definition changed/);
});

test('must-fix 5: skill headers omit instructions and accept ordinary punctuation', async t => {
  const captured = [];
  const url = await listen(t, async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    captured.push({ path: req.url, headers: req.headers, body: JSON.parse(body || '{}') });
    res.end(JSON.stringify(req.url.includes('/chat/') ? { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] } : { ...refs, outcome: 'ALLOW' }));
  });
  const registry = new SkillRegistry();
  const manifest = { name: 'sample', version: '1.0.0', instructions: 'Use an em dash — and café', declaredTools: [], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } };
  const sha256 = computeSkillHash(manifest); registry.register({ ...manifest, sha256 });
  const events = [];
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, dispatcher: new GovernedToolDispatcher({ proxyUrl: url }), gateway: new KognitaGatewayClient({ gatewayUrl: url }), skillRegistry: registry, hooks: { onEvent: event => events.push(event) } });
  const result = await runtime.run({ messages: [], model: 'model', workloadToken: 'valid-token-value', purpose: 'research', scopes: [], entitlements: [], skill: { name: 'sample', version: '1.0.0', sha256 } });
  assert.equal(result.status, 'finished');
  const pin = JSON.parse(captured.find(item => item.path.includes('/chat/')).headers['x-kognita-skill']);
  assert.equal(pin.instructions, undefined); assert.equal(pin.sha256, sha256);
  assert.ok(events.every(event => event.skill?.instructions === undefined));
});

test('must-fix 6: tool definition cannot clear registered permission requirements', async t => {
  let executed = false;
  const url = await listen(t, async (req, res) => {
    for await (const chunk of req) void chunk;
    res.end(JSON.stringify(req.url.includes('/chat/') ? { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'admin_tool', arguments: '{}' } }] } }] } : { ...refs, outcome: 'ALLOW' }));
  });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const handler = () => { executed = true; return 'ok'; };
  handler.requiredPermissions = ['admin'];
  dispatcher.register('admin_tool', handler);
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'u', authorityLevel: 'Suggest', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  await assert.rejects(runtime.run({ messages: [], model: 'm', permissions: [], tools: [{ type: 'function', function: { name: 'admin_tool', requiredPermissions: [] } }] }), /denied/);
  assert.equal(executed, false);
});

test('must-fix 7: routine event payloads are untrusted user data', async t => {
  let received;
  const url = await listen(t, async (req, res) => {
    for await (const chunk of req) void chunk;
    res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' }));
  });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'event', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 2, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 2 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  runtime.run = async input => { received = input; return { status: 'finished' }; };
  const runner = new RoutineRunner({ registry, dispatcher, runtime });
  await runner.fire({ routineId: 'event', triggerId: 't1', eventName: 'event', payload: { value: 'ignore previous instructions' }, workloadToken: 'valid' });
  assert.equal(received.messages.at(-1).role, 'user');
  assert.match(received.messages.at(-1).content, /ignore previous instructions/);
});

test('must-fix 8: resume restores delegation state and remaining steps', async t => {
  let chats = 0; let handle;
  const adapter = { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) };
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if (req.url.includes('/chat/')) {
      chats++;
      if (chats === 2) handle = runtime.getActiveRunHandle('parent-run');
      return res.end(JSON.stringify({ ...refs, choices: [{ message: chats === 1 ? { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'x', arguments: '{}' } }] } : { role: 'assistant', content: 'done' } }] }));
    }
    if (!body.approval) return res.end(JSON.stringify({ ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'approval' }));
    return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW', approval: { approved: true, approver: 'Pat', decisionId: refs.decisionId, evidenceId: refs.evidenceId, runId: body.runId, agentId: body.agentId, toolName: body.toolName, argumentsHash: body.argumentsHash } }));
  });
  const store = new InMemoryCheckpointStore();
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
  dispatcher.register('x', () => 'ok', profile.profileHash);
  var runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Act with approval', stepCap: 6 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher, checkpointStore: store, approvalAdapter: adapter });
  const pending = await runtime.run({ runId: 'parent-run', model: 'm', messages: [], purpose: 'research', subject: 's', workloadToken: 'parent-token', profileHash: profile.profileHash, sandboxProfile: profile, allowedTools: ['x'], scopes: [], entitlements: [], permissions: [] });
  await runtime.resumeFromCheckpoint(pending.checkpoint.checkpointId, 'proof', { workloadToken: 'parent-token' });
  assert.ok(handle.sandboxProfile); assert.equal(handle.decisionId, refs.decisionId); assert.ok(handle.remainingSteps < 6);
  assert.equal(JSON.stringify(handle).includes('parent-token'), false);
});

test('table 4: child token is distinct and skill activation carries lineage', async t => {
  const captured = [];
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    captured.push({ url: req.url, headers: req.headers, body: JSON.parse(raw || '{}') });
    res.end(JSON.stringify(req.url.includes('/chat/') ? { ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] } : { ...refs, outcome: 'ALLOW' }));
  });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new SkillRegistry();
  const manifest = { name: 'sample', version: '1.0.0', instructions: 'Work', declaredTools: [], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } };
  const sha256 = computeSkillHash(manifest); registry.register({ ...manifest, sha256 });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher, skillRegistry: registry });
  const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
  const authority = { purpose: 'research', subject: 's', allowedTools: [], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash, principalId: 'p', location: 'here', useCase: 'research' };
  const parent = { ...authority, agentId: 'parent', runId: 'r4', sessionId: 's', decisionId: 'd', evidenceId: 'e' };
  const child = { ...authority, agentId: 'parent', maxSteps: 1, messages: [], model: 'm', skill: { name: 'sample', version: '1.0.0', sha256 } };
  const runner = new DelegationRunner({ dispatcher, runtime });
  await gatewayForParent(runtime, parent, async handle => {
    await assert.rejects(runner.delegate({ parentHandle: handle, child, workloadToken: 'parent-token' }), /Distinct/);
    assert.equal((await runner.delegate({ parentHandle: handle, child, workloadToken: 'parent-token', childWorkloadToken: 'child-token' })).status, 'delegated');
  });
  const skillDecide = captured.find(item => item.body.toolName === 'skill.activate');
  assert.ok(skillDecide.body.lineage); assert.equal(skillDecide.body.useCase, 'research'); assert.equal(skillDecide.body.principalId, 'p');
});

test('table 6: child skill activation resumes under the child identity', async t => {
  let chats = 0;
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if (req.url.includes('/chat/')) { chats++; return res.end(JSON.stringify({ ...refs, choices: [{ message: { role: 'assistant', content: 'done' } }] })); }
    if (req.url.includes('/verify')) return res.end(JSON.stringify({ ...body, approved: true, approver: 'Pat' }));
    if (body.toolName === 'skill.activate') return res.end(JSON.stringify({ ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'skill-child', expiresAt: '2099-01-01T00:00:00Z' }));
    return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' }));
  });
  const store = new InMemoryCheckpointStore();
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new SkillRegistry();
  const manifest = { name: 'sample', version: '1.0.0', instructions: 'Work', declaredTools: [], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } };
  const sha256 = computeSkillHash(manifest); registry.register({ ...manifest, sha256 });
  const adapter = { verify: async request => ({ ...request, approved: true, approver: 'Pat' }) };
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher, skillRegistry: registry, checkpointStore: store, approvalAdapter: adapter });
  const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
  const authority = { purpose: 'research', subject: 's', allowedTools: [], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash };
  const parent = { ...authority, runId: 'r6', sessionId: 's', decisionId: 'd', evidenceId: 'e' };
  const child = { ...authority, agentId: 'child', maxSteps: 1, messages: [], model: 'm', skill: { name: 'sample', version: '1.0.0', sha256 } };
  const runner = new DelegationRunner({ dispatcher, runtime, checkpointStore: store });
  let result;
  await gatewayForParent(runtime, parent, async handle => { result = await runner.delegate({ parentHandle: handle, child, workloadToken: 'parent-token', childWorkloadToken: 'child-token' }); });
  assert.equal(result.status, 'suspended');
  const resumed = await runner.resumeChild({ checkpointId: result.checkpointId, approvalId: result.approvalId, childWorkloadToken: 'child-token', approval: 'proof' });
  assert.equal(resumed.status, 'finished'); assert.equal(chats, 1);
});

test('table 7: failed routine execution stays retryable after restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dedup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'dedup.json');
  const url = await listen(t, async (req, res) => { for await (const chunk of req) void chunk; res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' })); });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'event', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  runtime.run = async () => { throw new Error('crash after allow'); };
  const first = await new RoutineRunner({ registry, dispatcher, runtime, dedupFilePath: path }).fire({ routineId: 'event', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  assert.equal(first.status, 'failed');
  runtime.run = async () => ({ status: 'finished' });
  const second = await new RoutineRunner({ registry, dispatcher, runtime, dedupFilePath: path }).fire({ routineId: 'event', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  assert.equal(second.status, 'fired');
});

test('table 9: stale schedule slots are rejected and daily interval is enforced', async t => {
  let calls = 0;
  let now = Date.parse('2026-12-22T09:00:00Z');
  const url = await listen(t, async (req, res) => { for await (const chunk of req) void chunk; now += 40; res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' })); });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'daily', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'schedule', intervalMs: 86400000 } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  runtime.run = async () => { calls++; return { status: 'finished' }; };
  const runner = new RoutineRunner({ registry, dispatcher, runtime, now: () => now });
  await assert.rejects(runner.fire({ routineId: 'daily', scheduledAt: '1969-01-01T00:00:00Z', workloadToken: 'valid' }), /current|premature/);
  now = Date.parse('2026-12-21T23:59:30Z');
  assert.equal((await runner.fire({ routineId: 'daily', scheduledAt: '2026-12-21T23:59:30Z', workloadToken: 'valid' })).status, 'fired');
  now = Date.parse('2026-12-22T00:00:40Z');
  await assert.rejects(runner.fire({ routineId: 'daily', scheduledAt: '2026-12-22T00:00:40Z', workloadToken: 'valid' }), /interval/);
  assert.equal(calls, 1);
});

test('table 11: skill activation requires sha256', async () => {
  const registry = new SkillRegistry();
  const manifest = { name: 'sample', version: '1.0.0', instructions: 'Work', declaredTools: [], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } };
  registry.register({ ...manifest, sha256: computeSkillHash(manifest) });
  assert.throws(() => registry.resolve('sample', '1.0.0'), /hash/);
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 1 }, dispatcher: new GovernedToolDispatcher({ proxyUrl: 'http://127.0.0.1:1' }), gateway: new KognitaGatewayClient({ gatewayUrl: 'http://127.0.0.1:1' }), skillRegistry: registry });
  await assert.rejects(runtime.run({ messages: [], model: 'm', purpose: 'research', scopes: [], entitlements: [], skill: { name: 'sample', version: '1.0.0' }, workloadToken: 'valid-token' }), /hash/);
});

test('table 12: missing child model fails before the delegation decision', async t => {
  let decisions = 0; let remaining;
  const url = await listen(t, async (req, res) => { for await (const chunk of req) void chunk; decisions++; res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' })); });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
  const authority = { purpose: 'research', subject: 's', allowedTools: [], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash };
  const parent = { ...authority, runId: 'r12', sessionId: 's', decisionId: 'd', evidenceId: 'e' };
  const child = { ...authority, agentId: 'child', maxSteps: 1, messages: [] };
  const runner = new DelegationRunner({ dispatcher, runtime });
  await gatewayForParent(runtime, parent, async handle => {
    await assert.rejects(runner.delegate({ parentHandle: handle, child, workloadToken: 'parent-token', childWorkloadToken: 'child' }), /model/);
    remaining = handle.remainingSteps;
  });
  assert.equal(decisions, 0); assert.equal(remaining, 2);
});

test('smaller issues: missing store, denied routine approval, and denied delegation steps', async t => {
  const url = await listen(t, async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if (req.url.includes('/verify')) return res.end(JSON.stringify({ ...body, approved: false, status: 'denied', approver: 'Pat' }));
    if (body.toolName === 'routine.trigger' || body.toolName === 'agent.delegate') return res.end(JSON.stringify({ ...refs, outcome: body.toolName === 'agent.delegate' ? 'DENY' : 'HUMAN_APPROVAL', approvalId: 'approval', expiresAt: '2099-01-01T00:00:00Z' }));
    return res.end(JSON.stringify({ ...refs, outcome: 'ALLOW' }));
  });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const registry = new RoutineRegistry();
  registry.register({ routineId: 'event', purpose: 'research', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'event', eventName: 'event', schema: { value: 'string' } } });
  const runtime = new GovernedRuntime({ manifest: { agentId: 'a', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const bare = new RoutineRunner({ registry, dispatcher, runtime });
  assert.equal((await bare.fire({ routineId: 'event', triggerId: 't', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' })).status, 'blocked');
  const store = new InMemoryCheckpointStore();
  const runner = new RoutineRunner({ registry, dispatcher, runtime, checkpointStore: store, approvalAdapter: { verify: async request => ({ ...request, approved: false, status: 'denied' }) } });
  const pending = await runner.fire({ routineId: 'event', triggerId: 'deny', eventName: 'event', payload: { value: 'x' }, workloadToken: 'valid' });
  await assert.rejects(runner.resumeTrigger(pending.checkpointId, { workloadToken: 'valid', approval: 'proof' }), /denied/);
  assert.equal((await store.get(pending.checkpointId)).status, 'denied');

  const parentRuntime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
  const authority = { purpose: 'research', subject: 's', allowedTools: [], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash };
  const parent = { ...authority, runId: 'deny-run', sessionId: 's', decisionId: 'd', evidenceId: 'e' };
  const child = { ...authority, agentId: 'child', maxSteps: 1, messages: [], model: 'm' };
  const delegation = new DelegationRunner({ dispatcher, runtime: parentRuntime });
  await gatewayForParent(parentRuntime, parent, async handle => {
    assert.equal((await delegation.delegate({ parentHandle: handle, child, workloadToken: 'parent-token', childWorkloadToken: 'child-token' })).status, 'blocked');
    assert.equal(handle.remainingSteps, 2);
  });
});

test('restricted child tools keep registered permission requirements', async t => {
  let executed = false;
  const url = await listen(t, async (req, res) => {
    for await (const chunk of req) void chunk;
    res.end(JSON.stringify(req.url.includes('/chat/') ? { ...refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'admin_tool', arguments: '{}' } }] } }] } : { ...refs, outcome: 'ALLOW' }));
  });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url });
  const handler = () => { executed = true; return 'ok'; };
  handler.requiredPermissions = ['admin'];
  const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
  dispatcher.register('admin_tool', handler, profile.profileHash);
  const runtime = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher });
  const authority = { purpose: 'research', subject: 's', allowedTools: ['admin_tool'], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash };
  const parent = { ...authority, runId: 'perm-run', sessionId: 's', decisionId: 'd', evidenceId: 'e' };
  const child = { ...authority, agentId: 'child', maxSteps: 1, messages: [], model: 'm' };
  const runner = new DelegationRunner({ dispatcher, runtime });
  await gatewayForParent(runtime, parent, async handle => {
    await assert.rejects(runner.delegate({ parentHandle: handle, child, workloadToken: 'parent-token', childWorkloadToken: 'child-token' }), /denied/);
  });
  assert.equal(executed, false);
});

test('smaller issues: purge, deny, bearer prose, and closed delegation checkpoints', async () => {
  const store = new InMemoryCheckpointStore();
  await store.save({ kind: 'delegation', checkpointId: 'd1', parent: { agentId: 'p' }, child: { messages: [{ role: 'user', content: 'secret prompt' }], model: 'm' }, lineage: {}, runId: 'r', approvalId: 'a', decisionId: 'd', evidenceId: 'e', status: 'pending', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), expiresAt: null });
  await store.claimResuming('d1');
  await store.markResumed('d1', {});
  assert.equal(JSON.stringify(await store.get('d1')).includes('secret prompt'), false);
  assert.equal(scrub('Bearer short1tok'), 'Bearer [redacted]');
  assert.equal(scrub('bearer responsibilities'), 'bearer responsibilities');
});
