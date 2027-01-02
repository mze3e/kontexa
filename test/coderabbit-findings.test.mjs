import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GovernedRuntime } from '../src/runtime.js';
import { GovernedToolDispatcher, argumentsHash } from '../src/dispatcher.js';
import { KognitaGatewayClient } from '../src/gateway.js';
import { SkillRegistry, computeSkillHash } from '../src/skills.js';
import { KognosClient } from '../src/kognos.js';
import { RoutineRegistry, RoutineRunner } from '../src/routines.js';
import { DelegationRunner } from '../src/delegation.js';
import { createEnvironmentProfile } from '../src/sandbox.js';
import { FileCheckpointStore, InMemoryCheckpointStore } from '../src/checkpoints.js';
import { ApprovalInbox } from '../src/approvals.js';
import { scrub } from '../src/step5-common.js';

// Each test names the CodeRabbit thread (r…) or architecture finding (A…) it covers.
const refs = { decisionId: 'decision', evidenceId: 'evidence', citations: ['source'] };
const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
const adapter = { verify: async request => ({ ...request, approved: true, approver: 'Pat' }), decide: async request => ({ ...request, accepted: true, approval: 'proof' }) };
const authority = { purpose: 'research', subject: 's', allowedTools: ['pay'], scopes: [], entitlements: [], permissions: [], sandboxProfile: profile, profileHash: profile.profileHash, useCase: 'research' };
const callTool = (name = 'pay', args = '{}') => ({ role: 'assistant', tool_calls: [{ id: 'c', function: { name, arguments: args } }] });
const done = { role: 'assistant', content: 'done' };
const usedTool = body => (body.messages ?? []).some(message => message.role === 'tool');

async function read(req) { let raw = ''; for await (const chunk of req) raw += chunk; return JSON.parse(raw || '{}'); }
// chat(body, agent) returns a message, or null for a model outage. decide(body) returns the decision fields.
async function kognita(t, { chat = () => done, decide = () => ({ outcome: 'ALLOW' }), mcp } = {}) {
  const server = http.createServer(async (req, res) => {
    const body = await read(req);
    const send = (value, status = 200) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
    if (req.url === '/mcp') return mcp(body, req, res, send);
    if (req.url.includes('/chat/')) { const message = await chat(body, req.headers['x-kognita-agent-id'], req.headers['x-kognita-run-id']); return message ? send({ ...refs, choices: [{ message }] }) : send({}, 500); }
    const decision = decide(body);
    send({ ...refs, ...decision, ...(body.approval && decision.outcome === 'ALLOW' ? { approval: { approved: true, approver: 'Pat', decisionId: refs.decisionId, evidenceId: refs.evidenceId, runId: body.runId, agentId: body.agentId, toolName: body.toolName, argumentsHash: body.argumentsHash } } : {}) });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}
function system(url, { store = new InMemoryCheckpointStore(), stepCap = 6, pay = () => 'paid', agentId = 'parent', skillRegistry } = {}) {
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: url }); dispatcher.register('pay', pay, profile.profileHash);
  const runtime = new GovernedRuntime({ manifest: { agentId, useCase: 'research', authorityLevel: 'Act with approval', stepCap }, gateway: new KognitaGatewayClient({ gatewayUrl: url }), dispatcher, checkpointStore: store, approvalAdapter: adapter, skillRegistry });
  return { store, dispatcher, runtime };
}
function payerSkill() {
  const registry = new SkillRegistry(); const manifest = { name: 'payer', version: '1.0.0', instructions: 'Pay', declaredTools: ['pay'], declaredPermissions: { purpose: 'research', scopes: [], entitlements: [] } };
  const sha256 = computeSkillHash(manifest); registry.register({ ...manifest, sha256 });
  return { registry, skill: { name: 'payer', version: '1.0.0', sha256 } };
}
const parentRun = { messages: [], model: 'm', runId: 'parent-run', sessionId: 's', workloadToken: 'parent-token', ...authority, decisionId: 'd', evidenceId: 'e' };
const childOf = (extra = {}) => ({ ...authority, agentId: 'child', maxSteps: 3, messages: [], model: 'm', ...extra });
const tokens = { workloadToken: 'parent-token', childWorkloadToken: 'child-token' };
function liveParent(runtime) { const handle = runtime.registerRun({ context: { runId: 'parent-run', sessionId: 's', agentId: 'parent', ...authority, decisionId: 'd', evidenceId: 'e', workloadToken: 'parent-token' }, allowedTools: ['pay'], sandboxProfile: profile, maxSteps: runtime.manifest.stepCap, steps: 0 }); return handle; }
function kognos(url, dispatcher) {
  const client = new KognosClient({ dispatcher, proxyUrl: `${url}/mcp`, profile: { workspaceRoot: '.', allowedHosts: [`127.0.0.1:${new URL(url).port}`], allowedSchemes: ['http:'], allowPrivateNetwork: true } }); client.register(); return client;
}
const direct = { agentId: 'parent', runId: 'direct', workloadToken: 'tok', purpose: 'research' };

test('r5014662796: legacy denial locations stop a call and business data does not', async t => {
  let make; const url = await kognita(t, { mcp: (body, _req, _res, send) => send({ jsonrpc: '2.0', id: body.id, ...make() }) });
  const client = kognos(url, new GovernedToolDispatcher({ proxyUrl: url }));
  const text = value => ({ result: { content: [{ type: 'text', text: JSON.stringify(value) }] } });
  for (const outcome of ['DENY', 'ESCALATE']) for (const body of [{ data: { outcome }, result: {} }, { data: { status: outcome }, result: {} }, text({ data: { outcome } }), text({ error: { data: { outcome } } })]) {
    make = () => body; await assert.rejects(client.call('health', {}, direct), error => error.outcome === outcome, JSON.stringify(body));
  }
  // An ALLOW elsewhere cannot outrank the legacy denial.
  make = () => ({ governance: { outcome: 'ALLOW' }, data: { outcome: 'DENY' }, result: {} });
  await assert.rejects(client.call('health', {}, direct), error => error.outcome === 'DENY');
  make = () => ({ data: { outcome: 'HUMAN_APPROVAL', approvalId: 'legacy-ap' }, result: {} });
  assert.equal((await client.call('health', {}, direct)).checkpoint.approvalId, 'legacy-ap');
  for (const body of [{ data: { outcome: 'settled', status: 'OK' }, result: {} }, text({ data: { outcome: 'won', status: 'DENY' } }), text({ status: 'DENY' }), text({ data: { outcome: 'denied' } }), { result: { status: 'DENY' } }]) {
    make = () => body; assert.equal((await client.call('health', {}, direct)).status, 'executed', JSON.stringify(body));
  }
});

test('r5014662809: an HTTP 202 suspension keeps the approval ID nested in the result', async t => {
  let result; const url = await kognita(t, { chat: () => callTool('health'), mcp: (body, _req, _res, send) => send({ jsonrpc: '2.0', id: body.id, result }, 202) });
  for (result of [{ approvalId: 'nested', expiresAt: '2099-01-01T00:00:00Z' }, { structuredContent: { approval_id: 'nested', expiresAt: '2099-01-01T00:00:00Z' } }]) {
    const { runtime, dispatcher, store } = system(url); kognos(url, dispatcher);
    const run = await runtime.run({ messages: [], model: 'm', workloadToken: 'tok', purpose: 'research' });
    const saved = await store.get(run.checkpoint.checkpointId);
    assert.equal(saved.approvalId, 'nested'); assert.equal(saved.expiresAt, '2099-01-01T00:00:00Z');
  }
  // An ID in business data is not borrowed when a governance envelope chose the outcome.
  result = { approvalId: 'business', governance: { outcome: 'HUMAN_APPROVAL' } };
  const { runtime, dispatcher } = system(url); kognos(url, dispatcher);
  await assert.rejects(runtime.run({ messages: [], model: 'm', workloadToken: 'tok', purpose: 'research' }), /Missing Kognita approval ID/);
});

// CodeRabbit: a non-delegated client cannot prove its own write is on hold, so an unbound HUMAN_APPROVAL
// must stop the run for reconciliation instead of becoming a recoverable handler failure the model can repeat.
test('a non-delegated write with an unbound HUMAN_APPROVAL stops the run instead of repeating it', async t => {
  let calls = 0;
  const url = await kognita(t, {
    chat: body => { calls++; return usedTool(body) ? done : callTool('propose', JSON.stringify({ kind: 'working', payload: {} })); },
    mcp: (body, _req, res, send) => { res.statusCode = 403; send({ jsonrpc: '2.0', id: body.id, error: { code: -32003, message: 'HUMAN_APPROVAL',
      data: { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'ticket', expiresAt: '2099-01-01T00:00:00Z' } } }); }
  });
  const { runtime, dispatcher } = system(url); kognos(url, dispatcher);
  await assert.rejects(runtime.run({ messages: [], model: 'm', workloadToken: 'tok', purpose: 'research' }),
    error => !error.handlerFailed && /outcome unknown/.test(error.message));
  assert.equal(calls, 1, 'the model is never asked to repeat a write whose outcome is unknown');
});

test('r5014662742: child suspension and resumed delegation return every declared reference', async t => {
  const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.toolName === 'pay' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap' } : body.toolName === 'agent.delegate' && body.arguments.child.model === 'ask' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'del-ap' } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher } = system(url); const runner = new DelegationRunner({ dispatcher, runtime }); const handle = liveParent(runtime);
  const suspended = await runner.delegate({ parentHandle: handle, child: childOf(), ...tokens });
  assert.deepEqual([suspended.status, suspended.citations, suspended.outcome, suspended.evolveBoundary], ['suspended', ['source'], 'HUMAN_APPROVAL', 'Ask first']);
  const asked = await runner.delegate({ parentHandle: handle, child: childOf({ model: 'ask', allowedTools: [], messages: [{ role: 'tool', content: 'x' }] }), ...tokens });
  const resumed = await runner.resumeDelegation({ checkpointId: asked.checkpointId, approvalId: 'del-ap', approval: 'proof', ...tokens });
  assert.deepEqual([resumed.status, resumed.outcome, resumed.evolveBoundary], ['delegated', 'ALLOW', 'Always do']);
});

test('r5014662921: a resumed skill activation returns its outcome', async t => {
  const url = await kognita(t, { decide: () => ({ outcome: 'HUMAN_APPROVAL', approvalId: 'skill-ap' }) }); const { registry, skill } = payerSkill();
  const { dispatcher, store, runtime } = system(url, { skillRegistry: registry });
  const pending = await registry.activate({ ...skill, context: { runId: 'r', agentId: 'parent', useCase: 'research', workloadToken: 'tok', purpose: 'research', scopes: [], entitlements: [] }, allowedTools: ['pay'], dispatcher, checkpointStore: store });
  const activated = await runtime.resumeSkill(pending.checkpointId, 'proof', { workloadToken: 'tok' });
  assert.deepEqual([activated.status, activated.outcome, activated.evolveBoundary], ['activated', 'ALLOW', 'Always do']);
});

test('r5016507446: the decision path accepts only camelCase references and fails closed otherwise', async t => {
  let decision; const url = await kognita(t, { chat: () => callTool(), decide: () => decision }); let paid = 0;
  for (decision of [{ outcome: 'HUMAN_APPROVAL', approval_id: '42' }, { outcome: 'ALLOW', evidenceId: undefined, evidence_id: 'e1' }]) {
    await assert.rejects(system(url, { pay: () => { paid++; } }).runtime.run({ messages: [], model: 'm' }), /Missing Kognita approval ID|decision failed/);
  }
  assert.equal(paid, 0);
});

test('r5016507488, A9: an approval with no resume route is refused before Kognita records it', async () => {
  let decisions = 0; const counting = { ...adapter, decide: async request => { decisions++; return { ...request, accepted: true }; } };
  const store = new InMemoryCheckpointStore(); const base = { runId: 'r', agentId: 'parent', approvalId: 'a', decisionId: 'd', evidenceId: 'e', status: 'pending' };
  await store.save({ ...base, checkpointId: 'tool', toolName: 'pay' });
  await store.save({ ...base, checkpointId: 'routine', toolName: 'routine.trigger', resumePayload: { kind: 'routine', context: {} } });
  await store.save({ ...base, checkpointId: 'delegation', kind: 'delegation', toolName: 'agent.delegate' });
  await store.save({ ...base, checkpointId: 'child', toolName: 'pay', resumePayload: { state: { context: { lineage: {} } } } });
  const { runtime } = system('http://127.0.0.1:9');
  for (const [options, ids] of [[{}, ['tool', 'routine', 'delegation', 'child']], [{ runtime }, ['routine', 'delegation', 'child']]]) for (const id of ids) {
    const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: counting, ...options });
    await assert.rejects(inbox.decide(id, { decision: 'approve' }, { name: 'Pat' }), error => error.statusCode === 503);
    assert.equal((await store.get(id)).status, 'pending');
  }
  assert.equal(decisions, 0);
  const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: counting });
  await inbox.decide('tool', { decision: 'deny' }, { name: 'Pat' });
  assert.equal((await store.get('tool')).status, 'denied', 'a denial never needs a resume route');
});

test('r5016507488: an inbox with only a routine runner resumes a tool approval raised inside a routine', async t => {
  let paid = 0; const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.toolName === 'pay' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap' } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher, store } = system(url, { pay: () => { paid++; return 'paid'; } }); const registry = new RoutineRegistry();
  registry.register({ routineId: 'job', purpose: 'research', subject: 's', agentId: 'parent', profileHash: profile.profileHash, maxSteps: 3, model: 'm', trigger: { type: 'event', eventName: 'go', schema: {} } });
  const runner = new RoutineRunner({ registry, dispatcher, runtime, checkpointStore: store, approvalAdapter: adapter });
  const fired = await runner.fire({ routineId: 'job', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' });
  const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: adapter, routineRunner: runner, workloadTokenProvider: () => 'tok' });
  assert.equal((await inbox.decide(fired.checkpointId, { decision: 'approve' }, { name: 'Pat' })).runOutcome, 'resumed'); assert.equal(paid, 1);
});

test('r5016507504: an approved delegation retry is charged to an active parent', async t => {
  let chats = 0; const url = await kognita(t, { chat: () => ++chats === 1 ? null : done, decide: body => body.toolName === 'agent.delegate' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'del-ap' } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher } = system(url); const runner = new DelegationRunner({ dispatcher, runtime }); const handle = liveParent(runtime);
  const { checkpointId } = await runner.delegate({ parentHandle: handle, child: childOf({ allowedTools: [] }), ...tokens });
  const input = { checkpointId, approvalId: 'del-ap', approval: 'proof', ...tokens };
  await assert.rejects(runner.resumeDelegation(input)); assert.equal(handle.remainingSteps, 2);
  assert.equal((await runner.resumeDelegation(input)).status, 'delegated'); assert.equal(handle.remainingSteps, 4);
});

for (const parentState of ['active', 'suspended']) test(`r5016507518: a resumed child returns unused steps to ${parentState === 'active' ? 'an active' : 'a suspended'} parent`, async t => {
  const seen = []; const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.toolName === 'pay' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: `${body.agentId}-ap` } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher } = system(url, { stepCap: 8 }); const runner = new DelegationRunner({ dispatcher, runtime });
  const complete = runtime.gateway.complete.bind(runtime.gateway); let delegated; let during;
  runtime.gateway.complete = async (body, context) => {
    if (context.agentId === 'parent') {
      const handle = runtime.getActiveRunHandle('parent-run');
      if (!delegated) { delegated = await runner.delegate({ parentHandle: handle, child: childOf({ maxSteps: 4 }), ...tokens }); if (parentState === 'active') { await finishChild(); during = handle.remainingSteps; } }
      else seen.push(handle.remainingSteps);
    }
    return complete(body, context);
  };
  const finishChild = () => runner.resumeChild({ checkpointId: delegated.checkpointId, childWorkloadToken: 'child-token', approvalId: 'child-ap', approval: 'proof' });
  const suspended = await runtime.run(parentRun);
  assert.equal(suspended.status, 'suspended');
  if (parentState === 'active') return assert.equal(during, 5, '8 minus 1 parent step and 2 child steps');
  await finishChild();
  await runtime.resumeFromCheckpoint(suspended.checkpoint.checkpointId, 'proof', { workloadToken: 'parent-token' });
  assert.deepEqual(seen, [4], '8 minus 2 parent steps and 2 child steps');
});

test('r5017551447, A3: a late denial never refunds another child reservation', async t => {
  const url = await kognita(t, { decide: body => body.toolName === 'agent.delegate' ? { outcome: 'HUMAN_APPROVAL', approvalId: `ap-${body.arguments.child.model}` } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher, store } = system(url); const runner = new DelegationRunner({ dispatcher, runtime });
  const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: adapter, delegationRunner: runner });
  const pending = []; const remaining = []; const complete = runtime.gateway.complete.bind(runtime.gateway);
  runtime.gateway.complete = async (body, context) => {
    const handle = runtime.getActiveRunHandle('parent-run'); const model = pending.length ? 'b' : 'a';
    pending.push(await runner.delegate({ parentHandle: handle, child: childOf({ model }), ...tokens }));
    if (model === 'b') { remaining.push(handle.remainingSteps); for (const { checkpointId } of pending) { await inbox.decide(checkpointId, { decision: 'deny' }, { name: 'Pat' }); remaining.push(handle.remainingSteps); } }
    return complete(body, context);
  };
  // The second run uses the same run ID and does not own A's reservation.
  await runtime.run(parentRun); await runtime.run(parentRun);
  assert.deepEqual(remaining, [2, 2, 5], 'denying A changes nothing, denying B returns its three steps');
});

test('r5017551447: reservations survive suspension, and a cap lowered on resume absorbs refunds', async () => {
  const { runtime } = system('http://127.0.0.1:9', { stepCap: 10 }); const state = { model: 'm', messages: [], context: { runId: 'r', agentId: 'parent', useCase: 'research' }, maxSteps: 10, steps: 2, remainingSteps: 8 };
  runtime.registerRun(state).reserveSteps(3, 'child-a');
  const { updateReferences: _updateReferences, ...saved } = state; assert.deepEqual([saved.remainingSteps, saved.reservations], [5, { 'child-a': 3 }]);
  for (const [stepCap, expected] of [[10, 8], [4, 2]]) {
    const later = new GovernedRuntime({ manifest: { agentId: 'parent', useCase: 'research', authorityLevel: 'Suggest', stepCap }, gateway: new KognitaGatewayClient({ gatewayUrl: 'http://127.0.0.1:9' }), dispatcher: new GovernedToolDispatcher({ proxyUrl: 'http://127.0.0.1:9' }) }); let remaining;
    later.tool = async () => { const handle = later.getActiveRunHandle('r'); assert.throws(() => handle.releaseSteps(1, 'child-b'), /step cap/); handle.releaseSteps(3, 'child-a'); remaining = handle.remainingSteps; throw new Error('stop'); };
    await assert.rejects(later.resume({ state: saved, pending: { ...refs, agentId: 'parent', runId: 'r', toolName: 'x', argumentsHash: argumentsHash({}) }, toolCall: { id: 'c', function: { name: 'x', arguments: '{}' } }, remainingCalls: [] }, refs), /stop/);
    assert.equal(remaining, expected, `cap ${stepCap} minus the 2 steps already used`);
  }
});

test('denying or expiring a child tool approval returns its unused steps to an active parent', async t => {
  let expiresAt; const url = await kognita(t, { chat: () => callTool(), decide: body => body.toolName === 'pay' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap', expiresAt } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher, store } = system(url); const runner = new DelegationRunner({ dispatcher, runtime }); const handle = liveParent(runtime);
  const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: adapter, delegationRunner: runner });
  const denied = await runner.delegate({ parentHandle: handle, child: childOf(), ...tokens }); assert.equal(handle.remainingSteps, 3);
  await inbox.decide(denied.checkpointId, { decision: 'deny' }, { name: 'Pat' }); assert.equal(handle.remainingSteps, 5);
  expiresAt = new Date(Date.now() - 1000).toISOString();
  await runner.delegate({ parentHandle: handle, child: childOf(), ...tokens }); await inbox.list(); assert.equal(handle.remainingSteps, 4);
});

test('A10: a delegation approval that cannot be saved releases its reservation', async t => {
  const url = await kognita(t, { decide: () => ({ outcome: 'HUMAN_APPROVAL', approvalId: 'del-ap' }) });
  const { runtime, dispatcher, store } = system(url); const runner = new DelegationRunner({ dispatcher, runtime }); const handle = liveParent(runtime);
  const save = store.save.bind(store); store.save = async () => { throw new Error('disk full'); };
  await assert.rejects(runner.delegate({ parentHandle: handle, child: childOf(), ...tokens }), /disk full/); assert.equal(handle.remainingSteps, 6);
  // If the record was written before the error, the approval can still run, so the steps stay reserved.
  store.save = async record => { await save(record); throw new Error('late failure'); };
  await assert.rejects(runner.delegate({ parentHandle: handle, child: childOf(), ...tokens }), /late failure/); assert.equal(handle.remainingSteps, 3);
});

test('r5017551436: a child that fails after its tool settles the reservation', async t => {
  const url = await kognita(t, { chat: body => usedTool(body) ? null : callTool(), decide: body => body.toolName === 'agent.delegate' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'del-ap' } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher, store } = system(url, { stepCap: 7 }); const runner = new DelegationRunner({ dispatcher, runtime }); const handle = liveParent(runtime);
  const { checkpointId } = await runner.delegate({ parentHandle: handle, child: childOf(), ...tokens }); assert.equal(handle.remainingSteps, 4);
  await assert.rejects(runner.resumeDelegation({ checkpointId, approvalId: 'del-ap', approval: 'proof', ...tokens }));
  assert.equal((await store.get(checkpointId)).status, 'resumed'); assert.equal(handle.remainingSteps, 5, '7 minus the two steps the child used');
});

// CodeRabbit: a terminal close on a mounted write left this branch funding a retry that the closed approval could never use.
test('a terminally closed mounted delegation settles its reservation instead of retaining a retry surcharge', async t => {
  const url = await kognita(t, { chat: body => usedTool(body) ? null : callTool() });
  const { runtime, dispatcher } = system(url, { stepCap: 6 }); const runner = new DelegationRunner({ dispatcher, runtime }); const handle = liveParent(runtime);
  const child = childOf({ maxSteps: 3 }); const runId = 'child-run';
  handle.reserveSteps(child.maxSteps, runId); assert.equal(handle.remainingSteps, 3);
  const parent = { runId: 'parent-run', sessionId: 's', agentId: 'parent', purpose: 'research', subject: 's' };
  const lineage = { parentRunId: 'parent-run', rootRunId: 'parent-run', delegationDepth: 1 };
  // A mounted write already committed this approval to a terminal close, so a later model failure
  // must settle the reservation on actual usage instead of reserving extra steps for a retry no approval will fund.
  const beforeTool = Object.assign(() => {}, { isClosed: () => false, mountedSent: () => true });
  await assert.rejects(runner.execute(parent, child, lineage, runId, refs, 'child-token', 'parent-token', undefined, beforeTool),
    /Kognita gateway request failed/);
  assert.equal(handle.remainingSteps, 4, '3 remaining plus the 1 unused step refunded on settlement, not retained for a retry surcharge');
  assert.equal(handle.reservedSteps(runId), 0);
});

for (const kind of ['memory', 'file']) for (const parentAlive of [true, false]) test(`r5017551430, A2: a failed child approval save keeps the delegation (${kind} store, parent ${parentAlive ? 'active' : 'ended'})`, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'handoff-')); t.after(() => rm(dir, { recursive: true, force: true })); let paid = 0; let chats = 0;
  const url = await kognita(t, { chat: body => { chats++; return usedTool(body) ? done : callTool(); }, decide: body => body.approval ? { outcome: 'ALLOW' } : body.toolName === 'agent.delegate' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'del-ap' } : { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap' } });
  const store = kind === 'file' ? new FileCheckpointStore(join(dir, 'cp.json')) : new InMemoryCheckpointStore();
  const { runtime, dispatcher } = system(url, { store, pay: () => { paid++; return 'paid'; } }); const runner = new DelegationRunner({ dispatcher, runtime });
  let checkpointId; const complete = runtime.gateway.complete.bind(runtime.gateway);
  if (parentAlive) ({ checkpointId } = await runner.delegate({ parentHandle: liveParent(runtime), child: childOf(), ...tokens }));
  else {
    runtime.gateway.complete = async (body, context) => { if (context.agentId !== 'parent') return complete(body, context); ({ checkpointId } = await runner.delegate({ parentHandle: runtime.getActiveRunHandle('parent-run'), child: childOf(), ...tokens })); return { ...refs, choices: [{ message: done }] }; };
    await runtime.run(parentRun);
  }
  const input = { checkpointId, approvalId: 'del-ap', approval: 'proof', ...tokens };
  const fail = async () => { throw new Error('disk full'); };
  // Fail the write that would store the child's approval, whichever way the source performs it.
  const locked = store.locked?.bind(store); let armed = true;
  if (kind === 'file') store.locked = (fn, write) => locked(async items => { const before = Object.keys(items.items).length; const value = await fn(items); if (armed && Object.keys(items.items).length > before) return fail(); return value; }, write);
  else { const save = store.save.bind(store); store.save = record => armed ? fail() : save(record); }
  await assert.rejects(runner.resumeDelegation(input), /disk full/);
  assert.equal((await store.get(checkpointId)).status, 'approved', 'the approved delegation can still continue');
  armed = false;
  const resumed = await runner.resumeDelegation(input); assert.equal(resumed.status, 'suspended');
  assert.equal((await store.get(resumed.checkpointId)).resumePayload.state.maxSteps, parentAlive ? 3 : 2, 'with no parent to charge, the retry gets only the steps left');
  assert.equal((await store.get(checkpointId)).status, 'resumed'); assert.equal((await store.listPending()).length, 1);
  assert.equal((await runner.resumeChild({ checkpointId: resumed.checkpointId, childWorkloadToken: 'child-token', approvalId: 'pay-ap', approval: 'proof' })).status, 'finished');
  assert.equal(paid, 1); assert.ok(chats <= 3 + (parentAlive ? 1 : 0), 'the retry stays inside the approved steps');
});

test('r5017551430: an approval and its successor change hands in one store write', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'handoff-')); t.after(() => rm(dir, { recursive: true, force: true }));
  for (const store of [new InMemoryCheckpointStore(), new FileCheckpointStore(join(dir, 'cp.json'))]) {
    await store.save({ checkpointId: 'old', status: 'pending', approvalId: '1', resumePayload: { a: 1 } });
    await assert.rejects(store.handoff('old', {}, { checkpointId: 'new', status: 'pending' }), /conflict/);
    assert.equal(await store.get('new'), null, 'an unclaimed approval cannot be handed over');
    await store.claimResuming('old');
    await assert.rejects(store.handoff('old', {}, { status: 'pending' }), /Invalid/);
    assert.deepEqual([(await store.get('old')).status, (await store.get('old')).resumePayload], ['resuming', { a: 1 }]);
    await store.handoff('old', { decisionId: 'd' }, { checkpointId: 'new', status: 'pending', approvalId: '2' });
    assert.deepEqual([(await store.get('old')).status, (await store.get('old')).resumePayload, (await store.get('new')).status], ['resumed', undefined, 'pending']);
  }
});

test('r5017551430: a failed nested approval save keeps an approved skill retryable, and a store without handoff still closes first', async t => {
  let approvals = 0; const url = await kognita(t, { chat: () => callTool(), decide: body => ({ outcome: 'HUMAN_APPROVAL', approvalId: body.toolName === 'pay' ? `pay-${++approvals}` : 'skill-ap' }) });
  for (const atomic of [true, false]) {
    const { registry, skill } = payerSkill(); const { runtime, store } = system(url, { skillRegistry: registry });
    const { checkpointId } = await runtime.run({ messages: [], model: 'm', workloadToken: 'tok', purpose: 'research', skill, profileHash: profile.profileHash });
    if (!atomic) store.handoff = undefined;
    const save = store.save.bind(store); store.save = async () => { throw new Error('disk full'); };
    await assert.rejects(runtime.resumeSkill(checkpointId, 'proof', { workloadToken: 'tok' }), /disk full/);
    assert.equal((await store.get(checkpointId)).status, atomic ? 'approved' : 'resumed');
    store.save = save;
    if (atomic) { assert.equal((await runtime.resumeSkill(checkpointId, 'proof', { workloadToken: 'tok' })).status, 'suspended'); assert.equal((await store.listPending()).length, 1); }
  }
});

test('r5017551430: a failed child skill approval save keeps the delegation, and a saved one replaces it', async t => {
  const url = await kognita(t, { decide: body => ({ outcome: 'HUMAN_APPROVAL', approvalId: body.toolName === 'skill.activate' ? 'skill-ap' : 'del-ap' }) });
  const { registry, skill } = payerSkill(); const { runtime, dispatcher, store } = system(url, { skillRegistry: registry }); const runner = new DelegationRunner({ dispatcher, runtime });
  const { checkpointId } = await runner.delegate({ parentHandle: liveParent(runtime), child: childOf({ skill }), ...tokens }); const input = { checkpointId, approvalId: 'del-ap', approval: 'proof', ...tokens };
  const save = store.save.bind(store); const seen = []; store.save = async () => { throw new Error('disk full'); };
  await assert.rejects(runner.resumeDelegation(input), /disk full/); assert.equal((await store.get(checkpointId)).status, 'approved');
  store.save = async record => { seen.push((await store.get(checkpointId)).status); return save(record); };
  assert.equal((await runner.resumeDelegation(input)).status, 'suspended');
  assert.deepEqual([seen, (await store.listPending()).map(item => item.toolName)], [['resumed'], ['skill.activate']], 'the two approvals are never live together');
});

test('r5017551420: expiry callbacks run only after the expiry is durable', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'expiry-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'cp.json'); const store = new FileCheckpointStore(path); const seen = [];
  for (const id of ['a', 'b']) await store.save({ checkpointId: id, status: 'pending', expiresAt: new Date(0).toISOString() });
  const locked = store.locked.bind(store); store.locked = (fn, write) => locked(async items => { await fn(items); throw new Error('write failed'); }, write);
  await assert.rejects(store.listPending({}, record => seen.push(record.checkpointId)), /write failed/); assert.deepEqual(seen, []);
  store.locked = locked; const statuses = [];
  // The callback can read the store, so the lock is free and the expiry is visible.
  await store.listPending({}, record => { seen.push(record.checkpointId); statuses.push(store.get(record.checkpointId)); });
  assert.deepEqual(seen, ['a', 'b']); assert.deepEqual((await Promise.all(statuses)).map(item => item.status), ['expired', 'expired']);
  await store.listPending({}, record => seen.push(record.checkpointId)); assert.equal(seen.length, 2);
});

test('r5016507524: HTTP 404 and releaseRun clear live-run markers', async t => {
  let status = 200; const url = await kognita(t, { chat: body => (body.messages ?? []).filter(message => message.role === 'tool').length < 2 ? callTool('health') : done, mcp: (body, _req, res, send) => { res.setHeader('Mcp-Session-Id', 's'); send({ jsonrpc: '2.0', id: body.id, result: {} }, status); status = 404; } });
  const { runtime, dispatcher } = system(url); const client = kognos(url, dispatcher);
  await runtime.run({ messages: [], model: 'm', workloadToken: 'tok', purpose: 'research' });
  assert.deepEqual([client.sessions.size, client.liveRuns.size], [0, 0]);
  client.holdRun('held', 'parent'); client.releaseRun('held'); assert.equal(client.liveRuns.size, 0);
});

test('A7: sessions from direct calls stay bounded unless they are held', async t => {
  const url = await kognita(t, { mcp: (body, _req, res, send) => { res.setHeader('Mcp-Session-Id', 's'); send({ jsonrpc: '2.0', id: body.id, result: {} }); } });
  const client = kognos(url, new GovernedToolDispatcher({ proxyUrl: url })); client.holdRun('run-0', 'parent');
  for (let i = 0; i < 70; i++) await client.call('health', {}, { ...direct, runId: `run-${i}` });
  assert.equal(client.sessions.size, 64); assert.equal(client.liveRuns.size, 1); assert.ok([...client.sessions.keys()].some(key => key.includes('"run-0"')));
});

test('r5016507560: a retryable resume failure keeps the MCP session, and completion releases it', async t => {
  const sent = []; let outage = false;
  const url = await kognita(t, { chat: body => { const used = (body.messages ?? []).filter(message => message.role === 'tool').length; return used === 0 ? callTool('health') : used === 1 ? callTool('whoami') : done; }, decide: body => { if (outage) return { decisionId: '' }; return body.toolName === 'whoami' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: 'ap' } : { outcome: 'ALLOW' }; }, mcp: (body, req, res, send) => { sent.push(req.headers['mcp-session-id']); res.setHeader('Mcp-Session-Id', 'session-1'); send({ jsonrpc: '2.0', id: body.id, result: {} }); } });
  const { runtime, dispatcher } = system(url); const client = kognos(url, dispatcher);
  const { checkpoint } = await runtime.run({ messages: [], model: 'm', workloadToken: 'tok', purpose: 'research' });
  outage = true; await assert.rejects(runtime.resumeFromCheckpoint(checkpoint.checkpointId, 'proof', { workloadToken: 'tok' })); assert.equal(client.sessions.size, 1);
  outage = false; assert.equal((await runtime.resumeFromCheckpoint(checkpoint.checkpointId, 'proof', { workloadToken: 'tok' })).status, 'finished');
  assert.deepEqual(sent, [undefined, 'session-1']); assert.equal(client.sessions.size, 0);
});

test('r5026945709: an overlapping resume with the same run ID cannot remove the payment guard', async t => {
  let paid = 0; const statuses = []; const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.toolName === 'skill.activate' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'skill-ap' } : { outcome: 'ALLOW' } });
  const { registry, skill } = payerSkill(); let first;
  const { runtime, store } = system(url, { skillRegistry: registry, pay: async () => { paid++; statuses.push((await store.get(first)).status); return 'paid'; } });
  const input = { messages: [], model: 'm', runId: 'shared', workloadToken: 'tok', purpose: 'research', skill, profileHash: profile.profileHash };
  first = (await runtime.run(input)).checkpointId; const second = (await runtime.run(input)).checkpointId;
  const waiting = []; runtime.approvalAdapter = { verify: request => new Promise(resolve => waiting.push(() => resolve({ ...request, approved: true, approver: 'Pat' }))) };
  const complete = runtime.gateway.complete.bind(runtime.gateway); let releaseModel; const held = new Promise(resolve => { releaseModel = resolve; }); let modelStarted; const started = new Promise(resolve => { modelStarted = resolve; });
  runtime.gateway.complete = async (...args) => { modelStarted(); await held; return complete(...args); };
  const a = runtime.resumeSkill(first, 'proof', { workloadToken: 'tok' }); const b = runtime.resumeSkill(second, 'proof', { workloadToken: 'tok' }); const bRejected = assert.rejects(b, /Run already active/);
  while (waiting.length < 1) await new Promise(resolve => setImmediate(resolve));
  waiting[0](); await started;
  for (let i = 0; i < 20 && waiting.length < 2; i++) await new Promise(resolve => setImmediate(resolve));
  waiting[1]?.(); await bRejected; releaseModel(); await a;
  assert.deepEqual([paid, statuses], [1, ['resumed']], 'the approval must be closed before the payment');
  assert.ok(['pending', 'approved'].includes((await store.get(second)).status), 'the refused approval stays usable');
  assert.equal(runtime.toolGuards.size, 0);
  // A new run cannot take the run ID while a resume is still being verified.
  waiting.length = 0; const c = runtime.resumeSkill(second, 'proof', { workloadToken: 'tok' });
  while (!waiting.length) await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(runtime.run({ messages: [], model: 'm', runId: 'shared' }), /Run already active/);
  waiting[0](); assert.equal((await c).status, 'finished'); assert.equal(paid, 2);
});

test('r5026945712: invalid tool arguments do not spend a skill approval', async t => {
  let bad = true; let paid = 0; const url = await kognita(t, { chat: body => bad ? callTool('pay', '{oops') : usedTool(body) ? done : callTool(), decide: body => body.toolName === 'skill.activate' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'skill-ap' } : { outcome: 'ALLOW' } });
  const { registry, skill } = payerSkill(); const { runtime, store } = system(url, { skillRegistry: registry, stepCap: 2, pay: () => { paid++; return 'paid'; } });
  const { checkpointId } = await runtime.run({ messages: [], model: 'm', workloadToken: 'tok', purpose: 'research', skill, profileHash: profile.profileHash });
  await assert.rejects(runtime.resumeSkill(checkpointId, 'proof', { workloadToken: 'tok' }), /step cap/); assert.equal((await store.get(checkpointId)).status, 'approved');
  bad = false; assert.equal((await runtime.resumeSkill(checkpointId, 'proof', { workloadToken: 'tok' })).status, 'finished'); assert.equal(paid, 1);
  await assert.rejects(runtime.resumeSkill(checkpointId, 'proof', { workloadToken: 'tok' })); assert.equal(paid, 1);
});

const minute = { routineId: 'min', purpose: 'research', subject: 's', agentId: 'parent', profileHash: profile.profileHash, maxSteps: 2, model: 'm' };
function routineSystem(url, trigger, options = {}) {
  const { runtime, dispatcher, store } = system(url, options); const registry = new RoutineRegistry(); registry.register({ ...minute, trigger });
  return { runtime, dispatcher, store, registry, runner: extra => new RoutineRunner({ registry: extra?.registry ?? registry, dispatcher, runtime, checkpointStore: store, approvalAdapter: adapter, ...extra }) };
}

test('sibling of r5026945712: invalid tool arguments do not spend a routine approval', async t => {
  let bad = true; let paid = 0; const url = await kognita(t, { chat: body => bad ? callTool('pay', '{oops') : usedTool(body) ? done : callTool(), decide: body => body.toolName === 'routine.trigger' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'rap' } : { outcome: 'ALLOW' } });
  const { runner, store } = routineSystem(url, { type: 'event', eventName: 'go', schema: {} }, { pay: () => { paid++; return 'paid'; } });
  const routines = runner(); const { checkpointId } = await routines.fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' });
  const failed = await routines.resumeTrigger(checkpointId, { workloadToken: 'tok', approval: 'proof' });
  assert.deepEqual([failed.status, failed.retryable, (await store.get(checkpointId)).status], ['failed', true, 'approved']);
  bad = false; assert.equal((await routines.resumeTrigger(checkpointId, { workloadToken: 'tok', approval: 'proof' })).status, 'fired'); assert.equal(paid, 1);
});

test('r5025387933: after a restart the latest eligible retry is chosen', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'retry-')); t.after(() => rm(dir, { recursive: true, force: true })); const url = await kognita(t);
  const { runtime, runner } = routineSystem(url, { type: 'schedule', intervalMs: 60000 }); const outcomes = [false, true, false, true];
  runtime.run = async () => { if (!outcomes.shift()) throw new Error('outage'); return { status: 'finished' }; };
  let now; const options = { dedupFilePath: join(dir, 'dedup.json'), now: () => now }; let routines = runner(options);
  const fire = at => { now = Date.parse(at); return routines.fire({ routineId: 'min', scheduledAt: at, workloadToken: 'tok' }); };
  assert.equal((await fire('2026-12-22T09:00:55.200Z')).status, 'failed'); assert.equal((await fire('2026-12-22T09:01:54.800Z')).status, 'fired'); assert.equal((await fire('2026-12-22T09:02:54.400Z')).status, 'failed');
  routines = runner(options); const retried = await fire('2026-12-22T09:02:54.500Z');
  assert.deepEqual([retried.status, retried.triggerId], ['fired', '2026-12-22T09:03:00.000Z']);
});

test('A5: a firing does not claim an approval opened for an earlier routine definition', async t => {
  const url = await kognita(t, { decide: () => ({ outcome: 'HUMAN_APPROVAL', approvalId: 'rap' }) }); const trigger = { type: 'event', eventName: 'go', schema: {} };
  const { runner } = routineSystem(url, trigger); const changed = new RoutineRegistry(); changed.register({ ...minute, model: 'm2', trigger });
  const input = { routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' };
  const first = await runner().fire(input); assert.equal((await runner().fire(input)).status, 'suspended');
  const second = await runner({ registry: changed }).fire(input);
  assert.equal(second.status, 'blocked'); assert.match(second.reason, /earlier routine definition/); assert.equal(second.checkpointId, first.checkpointId);
});

for (const durable of [true, false]) test(`A8: a repeated firing returns the approval that is open now (${durable ? 'with' : 'without'} dedupFilePath)`, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'successor-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const url = await kognita(t, { chat: body => { const used = (body.messages ?? []).filter(message => message.role === 'tool').length; return used < 2 ? callTool('pay', JSON.stringify({ n: used })) : done; }, decide: body => body.toolName === 'pay' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: `pay-${body.arguments.n}` } : { outcome: 'ALLOW' } });
  const { runtime, runner } = routineSystem(url, { type: 'event', eventName: 'go', schema: {} }, {}); const routines = runner(durable ? { dedupFilePath: join(dir, 'd.json') } : {});
  const input = { routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' };
  const first = await routines.fire(input); assert.equal(first.status, 'suspended');
  const next = await runtime.resumeFromCheckpoint(first.checkpointId, 'proof', { workloadToken: 'tok' }); assert.equal(next.status, 'suspended');
  const repeated = await routines.fire(input);
  assert.deepEqual([repeated.status, repeated.checkpointId, repeated.approvalId], ['suspended', next.checkpoint.checkpointId, 'pay-1']);
});

test('A6: bearer credentials are masked and ordinary bearer wording is kept', async t => {
  for (const secret of ['Bearer AbCdEfGhIj', 'Bearer sk-abcdef', 'bearer QWERTYUIOP', 'Bearer abc.defghi', 'Bearer abcdefghijkl']) assert.equal(scrub(secret), 'Bearer [redacted]', secret);
  for (const prose of ['bearer securities', 'Bearer Instruments', 'bearer shares', 'Bearer responsibilities']) assert.equal(scrub(prose), prose);
  const url = await kognita(t, { chat: () => callTool('pay', JSON.stringify({ note: 'use Bearer AbCdEfGhIj for bearer securities' })), decide: () => ({ outcome: 'HUMAN_APPROVAL', approvalId: 'ap' }) });
  const { runtime, store } = system(url); const { checkpoint } = await runtime.run({ messages: [], model: 'm' });
  assert.deepEqual((await store.get(checkpoint.checkpointId)).redactedArguments, { note: 'use Bearer [redacted] for bearer securities' });
});

test('A4: a stored checkpoint from before per-run limits resumes under the manifest cap', async t => {
  let chats = 0; const url = await kognita(t, { chat: () => { chats++; return callTool(); }, decide: body => chats === 1 && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: 'ap' } : { outcome: 'ALLOW' } });
  const { runtime, store } = system(url, { stepCap: 3 }); const { checkpoint } = await runtime.run({ messages: [], model: 'm' }); const id = checkpoint.checkpointId; const { state } = store.items[id].resumePayload;
  const full = structuredClone(state); for (const key of ['maxSteps', 'remainingSteps', 'allowedTools', 'reservations', 'stepDeficit']) delete state[key];
  // A Step 5 checkpoint that has lost only its cap is still refused.
  store.items.edited = structuredClone({ ...store.items[id], checkpointId: 'edited', resumePayload: { ...store.items[id].resumePayload, checkpointId: 'edited', state: { ...full, maxSteps: undefined } } });
  await assert.rejects(runtime.resumeFromCheckpoint('edited', 'proof'), /Invalid checkpoint step cap/);
  await assert.rejects(runtime.resumeFromCheckpoint(id, 'proof'), /Run step cap exceeded/); assert.equal(chats, 3); assert.equal((await store.get(id)).status, 'resumed');
});

for (const payOutcome of ['ALLOW', 'HUMAN_APPROVAL']) test(`one routine approval is used once after a crash and recovery without dedupFilePath (pay ${payOutcome})`, async t => {
  let paid = 0; let crash = true; let approvals = 0; let stopped; const crashed = new Promise(resolve => { stopped = resolve; });
  const hang = () => { crash = false; stopped(); return new Promise(() => {}); };
  const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.toolName === 'routine.trigger' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'rap' } : payOutcome === 'ALLOW' ? { outcome: 'ALLOW' } : { outcome: 'HUMAN_APPROVAL', approvalId: `pay-${++approvals}` } });
  const store = new InMemoryCheckpointStore();
  // Each call builds a fresh runtime and runner, as a restarted process would.
  const start = () => routineSystem(url, { type: 'event', eventName: 'go', schema: {} }, { store, pay: () => { paid++; return crash ? hang() : 'paid'; } }).runner();
  const { checkpointId } = await start().fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' });
  const save = store.save.bind(store); if (payOutcome === 'HUMAN_APPROVAL') store.save = async record => { await save(record); return crash ? hang() : record; };
  start().resumeTrigger(checkpointId, { workloadToken: 'tok', approval: 'proof' }).catch(() => {}); await crashed;
  await store.recoverResuming(checkpointId, 0).catch(() => {});
  await start().resumeTrigger(checkpointId, { workloadToken: 'tok', approval: 'proof' }).catch(() => {});
  assert.deepEqual([paid, approvals, (await store.listPending()).length], payOutcome === 'ALLOW' ? [1, 0, 0] : [0, 1, 1]);
});

test('the dedup file does not keep model output', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dedup-')); t.after(() => rm(dir, { recursive: true, force: true })); const dedupFilePath = join(dir, 'd.json');
  const url = await kognita(t, { chat: () => ({ role: 'assistant', content: 'client-portfolio-text' }) }); const { runner } = routineSystem(url, { type: 'event', eventName: 'go', schema: {} });
  const input = { routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' };
  const fired = await runner({ dedupFilePath }).fire(input); assert.equal(fired.result.message.content, 'client-portfolio-text');
  const saved = await readFile(dedupFilePath, 'utf8'); assert.ok(saved.includes('completed')); assert.ok(!saved.includes('client-portfolio-text'));
  assert.equal((await runner({ dedupFilePath }).fire(input)).status, 'blocked');
});

// Findings from the cumulative review of 08862cb.
for (const kind of ['memory', 'file']) test(`a further approval for an approved tool call replaces the first one (${kind} store)`, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'further-')); t.after(() => rm(dir, { recursive: true, force: true }));
  let paid = 0; let asked = 0; const granted = new Set();
  // Kognita wants two approvals before it allows the payment.
  const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.approval && granted.size > 1 ? { outcome: 'ALLOW' } : { outcome: 'HUMAN_APPROVAL', approvalId: `ap-${++asked}` } });
  const { runtime, store } = system(url, { store: kind === 'file' ? new FileCheckpointStore(join(dir, 'cp.json')) : undefined, pay: () => { paid++; return 'paid'; } });
  const { checkpoint } = await runtime.run({ messages: [], model: 'm', workloadToken: 'tok' });
  // A handover that cannot be saved leaves the first approval usable.
  const handoff = store.handoff.bind(store); store.handoff = async () => { throw new Error('disk full'); };
  await assert.rejects(runtime.resumeFromCheckpoint(checkpoint.checkpointId, 'proof', { workloadToken: 'tok' }), /disk full/);
  assert.deepEqual((await store.listPending()).map(item => [item.checkpointId, item.status]), [[checkpoint.checkpointId, 'approved']]);
  store.handoff = handoff;
  const inbox = new ApprovalInbox({ checkpointStore: store, runtime, workloadTokenProvider: () => 'tok', approvalAdapter: { ...adapter, decide: async request => { granted.add(request.approvalId); return adapter.decide(request); } } });
  granted.add('ap-1');
  for (let i = 0; i < 5; i++) { const cards = await inbox.list(); if (!cards.length) break; assert.equal(cards.length, 1, 'only one approval is live'); await inbox.decide(cards[0].checkpointId, { decision: 'approve' }, { name: 'Pat' }); }
  assert.equal(paid, 1, 'one tool call pays once'); assert.equal((await store.listPending()).length, 0);
});

test('a crash after the proxy asks for another approval leaves one live approval', async t => {
  let stopped; const crashed = new Promise(resolve => { stopped = resolve; });
  const url = await kognita(t, { chat: () => callTool(), decide: body => body.approval ? { outcome: 'ALLOW' } : { outcome: 'HUMAN_APPROVAL', approvalId: 'ap-1' } });
  const { runtime, store } = system(url, { pay: () => { throw Object.assign(new Error('held'), { governanceOutcome: 'HUMAN_APPROVAL', approvalId: 'proxy-1' }); } });
  const { checkpoint } = await runtime.run({ messages: [], model: 'm', workloadToken: 'tok' });
  const save = store.save.bind(store); store.save = async record => { await save(record); stopped(); return new Promise(() => {}); };
  runtime.resumeFromCheckpoint(checkpoint.checkpointId, 'proof', { workloadToken: 'tok' }).catch(() => {}); await crashed;
  await store.recoverResuming(checkpoint.checkpointId, 0).catch(() => {});
  assert.deepEqual((await store.listPending()).map(item => item.approvalId), ['proxy-1']);
});

test('an expired delegation does not refund steps a failed attempt already used', async t => {
  const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.approval ? { outcome: 'ALLOW' } : { outcome: 'HUMAN_APPROVAL', approvalId: body.toolName === 'agent.delegate' ? 'del-ap' : 'pay-ap' } });
  const { runtime, dispatcher, store } = system(url); const runner = new DelegationRunner({ dispatcher, runtime }); let delegation; let remaining; let calls = 0;
  const complete = runtime.gateway.complete.bind(runtime.gateway);
  runtime.gateway.complete = async (body, context) => {
    calls++; const handle = runtime.getActiveRunHandle('parent-run');
    if (context.agentId === 'parent') { if (!delegation) delegation = await runner.delegate({ parentHandle: handle, child: childOf(), ...tokens }); else remaining = handle.remainingSteps; }
    return complete(body, context);
  };
  const suspended = await runtime.run(parentRun); const save = store.save; store.save = async () => { throw new Error('disk full'); };
  await assert.rejects(runner.resumeDelegation({ checkpointId: delegation.checkpointId, approvalId: 'del-ap', approval: 'proof', ...tokens }), /disk full/); store.save = save;
  store.items[delegation.checkpointId].expiresAt = new Date(0).toISOString();
  await new ApprovalInbox({ checkpointStore: store, approvalAdapter: adapter, delegationRunner: runner }).list();
  await runtime.resumeFromCheckpoint(suspended.checkpoint.checkpointId, 'proof', { workloadToken: 'parent-token' });
  assert.equal(calls, 3); assert.equal(remaining, 3, 'cap 6 minus two parent steps and one child step');
});

test('retries of a child skill approval stay inside the reserved steps', async t => {
  let calls = 0; const url = await kognita(t, { chat: (_body, agent) => { if (agent === 'child') calls++; return null; }, decide: body => body.toolName === 'skill.activate' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'skill-ap' } : { outcome: 'ALLOW' } });
  const { registry, skill } = payerSkill(); const { runtime, dispatcher, store } = system(url, { skillRegistry: registry }); const runner = new DelegationRunner({ dispatcher, runtime }); const handle = liveParent(runtime);
  const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: adapter, delegationRunner: runner });
  const attempt = id => assert.rejects(runner.resumeChild({ checkpointId: id, childWorkloadToken: 'child-token', approvalId: 'skill-ap', approval: 'proof' }));
  const first = await runner.delegate({ parentHandle: handle, child: childOf({ skill }), ...tokens }); assert.equal(handle.remainingSteps, 3);
  await attempt(first.checkpointId); assert.equal((await store.get(first.checkpointId)).status, 'approved');
  store.items[first.checkpointId].expiresAt = new Date(0).toISOString(); await inbox.list();
  assert.equal(handle.remainingSteps, 5, 'an expired approval refunds only the steps no attempt used');
  const second = await runner.delegate({ parentHandle: handle, child: childOf({ skill }), ...tokens }); calls = 0;
  for (let i = 0; i < 5; i++) await attempt(second.checkpointId);
  assert.equal(calls, 3); assert.equal((await store.get(second.checkpointId)).status, 'resumed'); assert.equal(handle.remainingSteps, 2);
});

test('a tool approval cannot resume under a run ID that a skill resume holds', async t => {
  const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.toolName === 'skill.activate' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'skill-ap' } : body.approval ? { outcome: 'ALLOW' } : { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap' } });
  const { registry, skill } = payerSkill(); const { runtime, store } = system(url, { skillRegistry: registry }); const input = { messages: [], model: 'm', runId: 'shared', workloadToken: 'tok' };
  const tool = await runtime.run(input); const pending = await runtime.run({ ...input, purpose: 'research', skill, profileHash: profile.profileHash });
  let verify; const waiting = new Promise(resolve => { verify = resolve; }); let started; const verifying = new Promise(resolve => { started = resolve; });
  runtime.approvalAdapter = { verify: async request => { if (request.toolName === 'skill.activate') { started(); await waiting; } return adapter.verify(request); } };
  const resumed = runtime.resumeSkill(pending.checkpointId, 'proof', { workloadToken: 'tok' }); await verifying;
  await assert.rejects(runtime.resumeFromCheckpoint(tool.checkpoint.checkpointId, 'proof', { workloadToken: 'tok' }), /Run already active/);
  verify(); assert.equal((await resumed).status, 'suspended'); assert.equal((await store.get(tool.checkpoint.checkpointId)).status, 'pending');
  assert.equal(runtime.suspensionGuards.size, 0);
});

for (const durable of [true, false]) for (const triggerOutcome of ['ALLOW', 'HUMAN_APPROVAL']) test(`a nested approval that was saved but reported as failed is not asked for twice (trigger ${triggerOutcome}, ${durable ? 'with' : 'without'} dedupFilePath)`, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'reported-')); t.after(() => rm(dir, { recursive: true, force: true })); let pays = 0;
  const url = await kognita(t, { chat: () => callTool(), decide: body => body.toolName === 'routine.trigger' ? { outcome: triggerOutcome, approvalId: 'rap' } : { outcome: 'HUMAN_APPROVAL', approvalId: `pay-${++pays}` } });
  const { runner, store } = routineSystem(url, { type: 'event', eventName: 'go', schema: {} }); const routines = runner(durable ? { dedupFilePath: join(dir, 'd.json') } : {});
  const input = { routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' };
  const pending = triggerOutcome === 'ALLOW' ? null : await routines.fire(input); const method = pending ? 'handoff' : 'save';
  const write = store[method].bind(store); store[method] = async (...args) => { await write(...args); throw new Error('reported as failed'); };
  const failed = pending ? await routines.resumeTrigger(pending.checkpointId, { workloadToken: 'tok', approval: 'proof' }) : await routines.fire(input); store[method] = write;
  assert.deepEqual([failed.status, failed.retryable, failed.approvalId], ['failed', false, 'pay-1']);
  assert.equal((await routines.fire(input)).approvalId, 'pay-1');
  assert.deepEqual((await store.listPending()).map(item => item.approvalId), ['pay-1']);
});

test('a routine approval stays retryable when its nested approval cannot be saved', async t => {
  let paid = 0; const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.approval ? { outcome: 'ALLOW' } : { outcome: 'HUMAN_APPROVAL', approvalId: body.toolName === 'pay' ? 'pay-ap' : 'rap' } });
  const { runtime, runner, store } = routineSystem(url, { type: 'event', eventName: 'go', schema: {} }, { pay: () => { paid++; return 'paid'; } }); const routines = runner();
  const { checkpointId } = await routines.fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' });
  const save = store.save; store.save = async () => { throw new Error('disk full'); };
  const failed = await routines.resumeTrigger(checkpointId, { workloadToken: 'tok', approval: 'proof' }); store.save = save;
  assert.deepEqual([failed.retryable, (await store.listPending()).map(item => item.checkpointId)], [true, [checkpointId]]);
  const next = await routines.resumeTrigger(checkpointId, { workloadToken: 'tok', approval: 'proof' }); assert.equal(next.status, 'suspended');
  assert.deepEqual((await store.listPending()).map(item => item.checkpointId), [next.checkpointId]);
  await runtime.resumeFromCheckpoint(next.checkpointId, 'proof', { workloadToken: 'tok' }); assert.equal(paid, 1);
});

// Findings from the cumulative review of 2c75245.
for (const path of ['delegate', 'resumeChild']) test(`steps stay reserved while a child approval is live that was saved but reported as failed (${path})`, async t => {
  let asked = 0; const url = await kognita(t, { chat: () => callTool(), decide: body => body.toolName === 'pay' ? { outcome: 'HUMAN_APPROVAL', approvalId: `pay-${++asked}` } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher, store } = system(url); const runner = new DelegationRunner({ dispatcher, runtime }); const handle = liveParent(runtime);
  const report = name => { const write = store[name].bind(store); store[name] = async (...args) => { await write(...args); throw new Error('connection lost'); }; return () => { store[name] = write; }; };
  let restore;
  if (path === 'delegate') { restore = report('save'); await assert.rejects(runner.delegate({ parentHandle: handle, child: childOf(), ...tokens }), /connection lost/); }
  else {
    const first = await runner.delegate({ parentHandle: handle, child: childOf(), ...tokens }); restore = report('handoff');
    await assert.rejects(runner.resumeChild({ checkpointId: first.checkpointId, childWorkloadToken: 'child-token', approvalId: 'pay-1', approval: 'proof' }), /connection lost/);
  }
  restore();
  const [live, ...others] = await store.listPending(); assert.equal(others.length, 0); assert.equal(live.resumePayload.state.remainingSteps, 2);
  assert.equal(handle.remainingSteps, 3, 'the live child can still use its reservation');
  // Once that approval closes, the parent gets back only what the child left.
  await new ApprovalInbox({ checkpointStore: store, approvalAdapter: adapter, delegationRunner: runner }).decide(live.checkpointId, { decision: 'deny' }, { name: 'Pat' });
  assert.equal(handle.remainingSteps, 5);
});

for (const when of ['while its state is saved', 'from a RUN_SUSPENDED listener']) test(`a suspending run cannot start a delegation outside its step cap (${when})`, async t => {
  let calls = 0; let started; const url = await kognita(t, { chat: (_body, agent) => { calls++; return agent === 'parent' ? callTool() : done; }, decide: body => body.toolName === 'pay' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap' } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher, store } = system(url); const runner = new DelegationRunner({ dispatcher, runtime }); let handle;
  const complete = runtime.gateway.complete.bind(runtime.gateway); runtime.gateway.complete = async (body, context) => { if (context.agentId === 'parent') handle = runtime.getActiveRunHandle('parent-run'); return complete(body, context); };
  const start = () => { started ??= runner.delegate({ parentHandle: handle, child: childOf(), ...tokens }).then(result => result.status, error => error.message); return started; };
  if (when.startsWith('while')) { const save = store.save.bind(store); store.save = async record => { await start(); return save(record); }; }
  else runtime.events.subscribe(event => { if (event.type === 'RUN_SUSPENDED') start(); });
  const suspended = await runtime.run(parentRun);
  assert.equal(await started, 'Active parent handle required'); assert.equal(calls, 1);
  assert.throws(() => handle.reserveSteps(1, 'late'), /not active/);
  assert.equal((await store.get(suspended.checkpoint.checkpointId)).resumePayload.state.remainingSteps, 5);
  await assert.rejects(runtime.run(parentRun).then(() => { throw new Error('unexpected'); }), /unexpected/, 'the run ID is free again');
});

test('a recovered child skill approval closes, because its used steps are unknown', async t => {
  let calls = 0; let stopped; const crashed = new Promise(resolve => { stopped = resolve; });
  const url = await kognita(t, { chat: () => { calls++; if (calls < 3) return callTool('pay', '{bad'); stopped(); return new Promise(() => {}); }, decide: body => body.toolName === 'skill.activate' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'skill-ap' } : { outcome: 'ALLOW' } });
  const { registry, skill } = payerSkill(); const { runtime, dispatcher, store } = system(url, { skillRegistry: registry }); const runner = new DelegationRunner({ dispatcher, runtime });
  const child = await runner.delegate({ parentHandle: liveParent(runtime), child: childOf({ skill }), ...tokens });
  const direct = await runtime.run({ messages: [], model: 'm', workloadToken: 'tok', purpose: 'research', profileHash: profile.profileHash, skill });
  runner.resumeChild({ checkpointId: child.checkpointId, childWorkloadToken: 'child-token', approvalId: 'skill-ap', approval: 'proof' }).catch(() => {}); await crashed;
  assert.equal((await store.recoverResuming(child.checkpointId, 0)).status, 'resumed');
  await store.claimResuming(direct.checkpointId); assert.equal((await store.recoverResuming(direct.checkpointId, 0)).status, 'approved', 'a skill approval outside a delegation stays usable');
});

test('a child cannot be given a tool, scope, entitlement or permission its parent lacks', async t => {
  let asked = 0; const url = await kognita(t, { decide: () => { asked++; return { outcome: 'ALLOW' }; } });
  const { runtime, dispatcher } = system(url); dispatcher.register('refund', () => 'refunded', profile.profileHash);
  const runner = new DelegationRunner({ dispatcher, runtime }); const handle = liveParent(runtime);
  for (const [key, value] of [['allowedTools', 'refund'], ['scopes', 'extra'], ['entitlements', 'extra'], ['permissions', 'extra']]) await assert.rejects(runner.delegate({ parentHandle: handle, child: childOf({ [key]: [value] }), ...tokens }), new RegExp(`${key} exceeds parent authority`));
  assert.equal(asked, 0, 'refused before Kognita is asked'); assert.equal(handle.remainingSteps, 6);
});

// Findings from the cumulative review of 336c465.
test('a second approval of the same child does not refund steps the first one is using', async t => {
  let calls = 0; let paid = 0; let running; let finish; const started = new Promise(resolve => { running = resolve; }); const gate = new Promise(resolve => { finish = resolve; });
  const url = await kognita(t, { chat: async () => { calls++; if (calls === 1) return callTool(); if (calls === 2) { running(); await gate; } return calls < 4 ? callTool('pay', '{bad') : done; }, decide: body => body.toolName === 'pay' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap' } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher, store } = system(url, { pay: () => { paid++; return 'paid'; } }); const runner = new DelegationRunner({ dispatcher, runtime }); const handle = liveParent(runtime);
  const child = await runner.delegate({ parentHandle: handle, child: childOf({ maxSteps: 4 }), ...tokens });
  // Both requests pass the first status check; the second verification returns after the first request has claimed and run the tool.
  let verified = 0; runtime.approvalAdapter = { ...adapter, verify: async request => { if (++verified === 2) await started; return adapter.verify(request); } };
  const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: adapter, delegationRunner: runner, workloadTokenProvider: () => ({ workloadToken: 'parent-token', childWorkloadToken: 'child-token' }) });
  await store.markApproved(child.checkpointId, { approval: 'proof' });
  const approve = () => inbox.decide(child.checkpointId, { decision: 'approve' }, { name: 'Pat' }); const first = approve(); const second = approve();
  assert.equal((await second).runOutcome, 'error'); assert.equal(handle.remainingSteps, 2, 'the running child still holds its steps');
  finish(); assert.equal((await first).runOutcome, 'resumed');
  assert.equal(paid, 1); assert.equal(calls, 4); assert.equal(handle.remainingSteps, 2, 'the child used all four of its steps');
});

test('a failed child returns its unused steps although a delegation it asked for is waiting for approval', async t => {
  let nested; let runner; const url = await kognita(t, { chat: async (_body, _agent, runId) => { nested = await runner.delegate({ parentHandle: runner.getActiveRunHandle(runId), child: childOf({ agentId: 'grandchild', maxSteps: 1 }), workloadToken: 'child-token', childWorkloadToken: 'grandchild-token' }); return null; }, decide: body => body.arguments.child.agentId === 'grandchild' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'nested-ap' } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher, store } = system(url); runner = new DelegationRunner({ dispatcher, runtime }); const handle = liveParent(runtime);
  await assert.rejects(runner.delegate({ parentHandle: handle, child: childOf({ maxSteps: 5 }), ...tokens }));
  assert.equal(nested.status, 'suspended'); assert.equal((await store.listPending()).length, 1);
  assert.equal(handle.remainingSteps, 4, 'one step used and one held by the nested delegation');
});

for (const [name, decision, expected] of [['denied', { outcome: 'DENY' }, 'blocked'], ['not decided', { citations: [] }, /Missing Kognita/], ['not saved', { outcome: 'HUMAN_APPROVAL', approvalId: 'child-ap' }, /disk full/]]) test(`a delegation ${name} after its parent suspended returns its steps when the parent resumes`, async t => {
  let calls = 0; let runner; let delegation; let left;
  const url = await kognita(t, { chat: async () => { if (++calls > 1) { left = runner.getActiveRunHandle('parent-run').remainingSteps; return done; } delegation = runner.delegate({ parentHandle: runner.getActiveRunHandle('parent-run'), child: childOf(), ...tokens }).then(result => result.status, error => error.message); return callTool(); }, decide: body => body.toolName !== 'pay' ? decision : body.approval ? { outcome: 'ALLOW' } : { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap' } });
  const { runtime, dispatcher, store } = system(url); runner = new DelegationRunner({ dispatcher, runtime });
  let release; const suspended = new Promise(resolve => { release = resolve; }); const decide = runner.decide.bind(runner); runner.decide = async (...args) => { await suspended; return decide(...args); };
  const parent = await runtime.run(parentRun); assert.equal(parent.status, 'suspended');
  const save = store.save.bind(store); if (name === 'not saved') store.save = async () => { throw new Error('disk full'); };
  release(); const outcome = await delegation; store.save = save;
  if (typeof expected === 'string') assert.equal(outcome, expected); else assert.match(outcome, expected);
  await runtime.resumeFromCheckpoint(parent.checkpoint.checkpointId, 'proof', { workloadToken: 'parent-token' });
  assert.equal(left, 4, 'only the parent has used steps');
});

for (const parentEnded of [false, true]) test(`a delegation approval that expires during a failed attempt returns its unused steps (${parentEnded ? 'finished' : 'active'} parent)`, async t => {
  const expiresAt = new Date(Date.now() + 400).toISOString(); let runner; let child;
  const url = await kognita(t, { chat: async (_body, agent) => {
    if (agent === 'parent') { child = await runner.delegate({ parentHandle: runner.getActiveRunHandle('parent-run'), child: childOf(), ...tokens }); return done; }
    await new Promise(resolve => setTimeout(resolve, Math.max(0, Date.parse(expiresAt) - Date.now()) + 20)); return parentEnded ? callTool() : null;
  }, decide: body => ({ outcome: 'HUMAN_APPROVAL', approvalId: `${body.toolName}-ap`, ...(body.toolName === 'pay' ? {} : { expiresAt }) }) });
  const { runtime, dispatcher, store } = system(url); runner = new DelegationRunner({ dispatcher, runtime }); let handle;
  if (parentEnded) { await runtime.run(parentRun); store.handoff = async () => { throw new Error('disk full'); }; }
  else { handle = liveParent(runtime); child = await runner.delegate({ parentHandle: handle, child: childOf(), ...tokens }); }
  const { runId } = (await store.get(child.checkpointId)).resumePayload;
  await assert.rejects(runner.resumeDelegation({ checkpointId: child.checkpointId, approvalId: 'agent.delegate-ap', approval: 'proof', ...tokens }), parentEnded ? /disk full/ : /gateway/);
  assert.equal((await store.get(child.checkpointId)).status, 'expired');
  if (parentEnded) assert.equal(runtime.settledReservations.get(runId), 2); else { assert.equal(handle.remainingSteps, 5); assert.equal(handle.reservedSteps(runId), 0); }
});

test('steps stay reserved when a child approval may be open but the store cannot be read', async t => {
  const url = await kognita(t, { chat: () => callTool(), decide: body => body.toolName === 'pay' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap' } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher, store } = system(url); const runner = new DelegationRunner({ dispatcher, runtime }); const handle = liveParent(runtime);
  const save = store.save.bind(store); store.save = async record => { await save(record); throw new Error('connection lost'); }; store.listPending = async () => { throw new Error('store unavailable'); };
  await assert.rejects(runner.delegate({ parentHandle: handle, child: childOf(), ...tokens }), /connection lost/);
  assert.equal(handle.remainingSteps, 3);
});

test('a child skill that fails after its approval closed returns the steps it did not use', async t => {
  let calls = 0; const url = await kognita(t, { chat: () => ++calls === 1 ? callTool() : null, decide: body => body.toolName === 'skill.activate' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'skill-ap' } : { outcome: 'ALLOW' } });
  const { registry, skill } = payerSkill(); const { runtime, dispatcher, store } = system(url, { skillRegistry: registry }); const runner = new DelegationRunner({ dispatcher, runtime }); const handle = liveParent(runtime);
  const child = await runner.delegate({ parentHandle: handle, child: childOf({ skill }), ...tokens });
  await assert.rejects(runner.resumeChild({ checkpointId: child.checkpointId, childWorkloadToken: 'child-token', approvalId: 'skill-ap', approval: 'proof' }), /gateway/);
  assert.equal((await store.get(child.checkpointId)).status, 'resumed'); assert.equal(handle.remainingSteps, 4);
});

// Findings from the cumulative review of b4b1a63.
test('overlapping approvals of a child cannot charge its nested delegation to a second handle', async t => {
  let childCalls = 0; let nestedCalls = 0; let decided = 0; let runner;
  const url = await kognita(t, { chat: (_body, agent) => agent === 'grandchild' ? (++nestedCalls < 3 ? callTool('pay', '{bad') : done) : ++childCalls === 1 ? callTool('hire') : childCalls < 4 ? callTool('pay', '{bad') : done, decide: body => body.toolName === 'hire' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: 'hire-ap' } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher, store } = system(url, { stepCap: 4 }); runner = new DelegationRunner({ dispatcher, runtime });
  dispatcher.register('hire', async (_args, context) => { const nested = await runner.delegate({ parentHandle: runner.getActiveRunHandle(context.runId), child: childOf({ agentId: 'grandchild' }), workloadToken: 'child-token', childWorkloadToken: 'grandchild-token' }); return nested.status; }, profile.profileHash);
  // The first request's tool decision is slow, so without the hold both requests have a live handle when the tool runs.
  const dispatch = GovernedToolDispatcher.prototype.dispatch; t.after(() => { GovernedToolDispatcher.prototype.dispatch = dispatch; });
  GovernedToolDispatcher.prototype.dispatch = async function (input) { if (input.toolName === 'hire' && input.approval && ++decided === 1) await new Promise(resolve => setTimeout(resolve, 60)); return dispatch.call(this, input); };
  const wide = { allowedTools: ['pay', 'hire'] };
  const parent = runtime.registerRun({ context: { ...authority, ...wide, runId: 'wide-run', sessionId: 's', agentId: 'parent', decisionId: 'd', evidenceId: 'e', workloadToken: 'parent-token' }, allowedTools: wide.allowedTools, sandboxProfile: profile, maxSteps: 4, steps: 0 });
  const child = await runner.delegate({ parentHandle: parent, child: childOf({ ...wide, maxSteps: 4 }), ...tokens });
  const approve = () => runner.resumeChild({ checkpointId: child.checkpointId, childWorkloadToken: 'child-token', approvalId: 'hire-ap', approval: 'proof' }).then(result => result.status, error => error.message);
  const outcomes = await Promise.all([approve(), approve()]);
  assert.ok(outcomes.includes('Run already active'), outcomes.join(', '));
  assert.ok(childCalls + nestedCalls <= 4, `${childCalls + nestedCalls} model calls against a cap of 4`);
  assert.equal(parent.remainingSteps, 0);
});

for (const delegated of [true, false]) test(`an overlapping approval of a ${delegated ? 'delegated child' : 'run'} is refused and keeps the MCP session of the run that continues`, async t => {
  const seen = []; let calls = 0; let running; let finish; const started = new Promise(resolve => { running = resolve; }); const gate = new Promise(resolve => { finish = resolve; });
  const url = await kognita(t, { mcp: (body, req, res, send) => { seen.push(req.headers['mcp-session-id']); res.setHeader('Mcp-Session-Id', 'session'); send({ jsonrpc: '2.0', id: body.id, result: {} }); }, chat: () => ++calls === 1 ? callTool('health') : calls === 2 ? callTool('whoami') : done, decide: body => body.toolName === 'health' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: 'health-ap' } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher } = system(url); const client = kognos(url, dispatcher); const runner = new DelegationRunner({ dispatcher, runtime });
  let verified = 0; runtime.approvalAdapter = { ...adapter, verify: async request => { if (++verified === 1) { running(); await gate; } return adapter.verify(request); } };
  const allowedTools = ['health', 'whoami'];
  let approve; let runId;
  if (delegated) {
    const parent = runtime.registerRun({ context: { ...authority, runId: 'parent-run', sessionId: 's', agentId: 'parent', decisionId: 'd', evidenceId: 'e', workloadToken: 'parent-token' }, allowedTools, sandboxProfile: profile, maxSteps: 6, steps: 0 });
    const child = await runner.delegate({ parentHandle: parent, child: childOf({ allowedTools }), ...tokens }); runId = child.runId;
    approve = () => runner.resumeChild({ checkpointId: child.checkpointId, childWorkloadToken: 'child-token', approvalId: 'health-ap', approval: 'proof' });
  } else {
    const run = await runtime.run({ messages: [], model: 'm', workloadToken: 'parent-token', purpose: 'research' }); runId = run.checkpoint.state.context.runId;
    approve = () => runtime.resumeFromCheckpoint(run.checkpoint.checkpointId, 'proof', { workloadToken: 'parent-token' });
  }
  client.sessions.set(JSON.stringify([runId, delegated ? 'child' : 'parent', null]), 'session');
  const first = approve(); await started; await assert.rejects(approve(), /Run already active/);
  assert.equal(verified, 1, 'refused before Kognita is asked'); assert.equal(client.sessions.size, 1);
  finish(); assert.equal((await first).status, 'finished'); assert.deepEqual(seen, ['session', 'session']);
});

for (const delegated of [true, false]) test(`a ${delegated ? 'delegated child' : 'run'} can be approved again after its first approval failed`, async t => {
  const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.toolName === 'pay' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap' } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher } = system(url); const runner = new DelegationRunner({ dispatcher, runtime }); let approve;
  if (delegated) { const child = await runner.delegate({ parentHandle: liveParent(runtime), child: childOf(), ...tokens }); approve = () => runner.resumeChild({ checkpointId: child.checkpointId, childWorkloadToken: 'child-token', approvalId: 'pay-ap', approval: 'proof' }); }
  else { const run = await runtime.run(parentRun); approve = () => runtime.resumeFromCheckpoint(run.checkpoint.checkpointId, 'proof', { workloadToken: 'parent-token' }); }
  runtime.approvalAdapter = { ...adapter, verify: async () => { throw new Error('Kognita unavailable'); } }; await assert.rejects(approve(), /Kognita unavailable/);
  runtime.approvalAdapter = adapter; assert.equal((await approve()).status, 'finished');
});

test('a child approval claimed by another process does not refund the steps that process is using', async t => {
  const url = await kognita(t, { chat: () => callTool(), decide: body => body.toolName === 'pay' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap' } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher, store } = system(url); const runner = new DelegationRunner({ dispatcher, runtime }); const handle = liveParent(runtime);
  const child = await runner.delegate({ parentHandle: handle, child: childOf(), ...tokens });
  runtime.approvalAdapter = { ...adapter, verify: async request => { await store.claimResuming(child.checkpointId); await store.markResumed(child.checkpointId, {}); return adapter.verify(request); } };
  await assert.rejects(runner.resumeChild({ checkpointId: child.checkpointId, childWorkloadToken: 'child-token', approvalId: 'pay-ap', approval: 'proof' }), /Checkpoint state conflict/);
  assert.equal(handle.remainingSteps, 3);
});

// Findings from the cumulative review of 635bc9a.
for (const outcome of ['fails', 'finishes']) test(`a child that ${outcome} while its parent waits on another approval settles against the parent's saved budget`, async t => {
  const calls = { parent: 0, child: 0 }; let outage = outcome === 'fails'; let decisionDown = true; let deciding; let release; const inDecision = new Promise(resolve => { deciding = resolve; }); const gate = new Promise(resolve => { release = resolve; }); let runner;
  const url = await kognita(t, { chat: (_body, agent) => { calls[agent]++; return agent === 'child' ? (outage ? null : outcome === 'fails' ? callTool('pay', '{bad') : done) : calls.parent === 1 ? callTool('hire') : calls.parent === 2 ? callTool('pay') : callTool('pay', '{bad'); }, decide: body => body.toolName === 'agent.delegate' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'hire-ap' } : body.toolName !== 'pay' ? { outcome: 'ALLOW' } : !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap' } : decisionDown ? { citations: [] } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher, store } = system(url); runner = new DelegationRunner({ dispatcher, runtime });
  dispatcher.register('hire', async (_args, context) => (await runner.delegate({ parentHandle: runner.getActiveRunHandle(context.runId), child: childOf(), ...tokens })).status, profile.profileHash);
  // Hold the parent's approved call in Kognita's decision, before the approval is claimed.
  const dispatch = GovernedToolDispatcher.prototype.dispatch; t.after(() => { GovernedToolDispatcher.prototype.dispatch = dispatch; });
  GovernedToolDispatcher.prototype.dispatch = async function (input) { if (input.toolName === 'pay' && input.approval && decisionDown) { deciding(); await gate; } return dispatch.call(this, input); };
  const run = await runtime.run({ ...parentRun, allowedTools: ['pay', 'hire'] }); const card = (await store.listPending()).find(item => item.kind === 'delegation');
  const approvePay = () => runtime.resumeFromCheckpoint(run.checkpoint.checkpointId, 'proof', { workloadToken: 'parent-token' });
  const approveHire = () => runner.resumeDelegation({ checkpointId: card.checkpointId, approvalId: 'hire-ap', approval: 'proof', ...tokens });
  const first = approvePay(); await inDecision;
  if (outcome === 'fails') await assert.rejects(approveHire(), /gateway/); else assert.equal((await approveHire()).status, 'delegated');
  release(); await assert.rejects(first, /decision failed/);
  outage = false; decisionDown = false; await approveHire().catch(() => {}); await assert.rejects(approvePay(), /step cap/);
  // Two parent steps, one child step, and then every step that is left.
  assert.deepEqual(calls, { parent: 5, child: 1 });
});

test('steps a child returns during its parent\'s approval are available once the approval is claimed', async t => {
  let calls = 0; let runner; let card; let left;
  const url = await kognita(t, { chat: (_body, agent) => agent === 'child' ? done : ++calls === 1 ? callTool('hire') : calls === 2 ? callTool('pay') : done, decide: body => body.toolName === 'agent.delegate' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'hire-ap' } : body.toolName === 'pay' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap' } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher, store } = system(url, { pay: () => { left = runner.getActiveRunHandle('parent-run').remainingSteps; return 'paid'; } }); runner = new DelegationRunner({ dispatcher, runtime });
  dispatcher.register('hire', async (_args, context) => (await runner.delegate({ parentHandle: runner.getActiveRunHandle(context.runId), child: childOf(), ...tokens })).status, profile.profileHash);
  const dispatch = GovernedToolDispatcher.prototype.dispatch; t.after(() => { GovernedToolDispatcher.prototype.dispatch = dispatch; });
  GovernedToolDispatcher.prototype.dispatch = async function (input) { if (input.toolName === 'pay' && input.approval) await runner.resumeDelegation({ checkpointId: card.checkpointId, approvalId: 'hire-ap', approval: 'proof', ...tokens }); return dispatch.call(this, input); };
  const run = await runtime.run({ ...parentRun, allowedTools: ['pay', 'hire'] }); card = (await store.listPending()).find(item => item.kind === 'delegation');
  assert.equal((await runtime.resumeFromCheckpoint(run.checkpoint.checkpointId, 'proof', { workloadToken: 'parent-token' })).status, 'finished');
  assert.equal(left, 3); // cap 6, two parent steps and one child step used
});

test('an event listener can approve a run that is still returning its suspension', async t => {
  const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.toolName === 'pay' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap' } : { outcome: 'ALLOW' } });
  const { runtime } = system(url); runtime.approvalAdapter = { ...adapter, verify: async request => { await new Promise(resolve => setTimeout(resolve, 10)); return adapter.verify(request); } };
  let approved; runtime.events.subscribe(event => { if (event.type === 'RUN_SUSPENDED') approved = runtime.resumeFromCheckpoint(event.checkpointId, 'proof', { workloadToken: 'parent-token' }); });
  assert.equal((await runtime.run(parentRun)).status, 'suspended'); assert.equal((await approved).status, 'finished');
});

for (const saved of [true, false]) test(`a routine whose nested approval save failed is ${saved ? 'not retryable while the store cannot be read' : 'retryable when the store shows nothing was saved'}`, async t => {
  const url = await kognita(t, { chat: () => callTool(), decide: body => body.toolName === 'pay' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap' } : { outcome: 'ALLOW' } });
  const { runner, store } = routineSystem(url, { type: 'event', eventName: 'go', schema: {} }); const routines = runner();
  const save = store.save.bind(store); const listPending = store.listPending.bind(store); let down = false;
  store.save = async record => { if (saved) { await save(record); down = true; } throw new Error('disk error'); };
  store.listPending = async (...args) => { if (down) throw new Error('disk error'); return listPending(...args); };
  const fire = () => routines.fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' });
  const first = await fire(); assert.equal(first.status, 'failed'); assert.equal(first.retryable, !saved);
  down = false; store.save = save; const second = await fire();
  assert.equal(second.status, saved ? 'failed' : 'suspended'); assert.equal((await listPending()).length, 1);
});

// Findings from the cumulative review of a3f2423.
const slowClaims = routines => { const { dedupStore } = routines; const locked = dedupStore.locked.bind(dedupStore); return hold => { dedupStore.locked = async (...args) => { const value = await locked(...args); await hold; return value; }; }; };

test('a routine that is still recording its suspension keeps the guards of the approval that already resumes it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'guards-')); t.after(() => rm(dir, { recursive: true, force: true }));
  let paid = 0; let asked = 0; let approvers = 0; let release; const gate = new Promise(resolve => { release = resolve; });
  // Kognita wants two approvals before it allows the payment.
  const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.toolName !== 'pay' || (body.approval && approvers > 1) ? { outcome: 'ALLOW' } : { outcome: 'HUMAN_APPROVAL', approvalId: `ap-${++asked}` } });
  const { runtime, runner, store } = routineSystem(url, { type: 'event', eventName: 'go', schema: {} }, { pay: () => { paid++; return 'paid'; } }); const routines = runner({ dedupFilePath: join(dir, 'd.json') });
  const slow = slowClaims(routines); let recorded; const fired = new Promise(resolve => { recorded = resolve; });
  runtime.approvalAdapter = { ...adapter, verify: async request => { await new Promise(resolve => setTimeout(resolve, 10)); return adapter.verify(request); } };
  // The approval arrives while the routine writes its claim, and the routine finishes while Kognita decides.
  const dispatch = GovernedToolDispatcher.prototype.dispatch; t.after(() => { GovernedToolDispatcher.prototype.dispatch = dispatch; });
  GovernedToolDispatcher.prototype.dispatch = async function (input) { if (input.approval) { release(); await fired; } return dispatch.call(this, input); };
  let first; runtime.events.subscribe(event => { if (event.type === 'RUN_SUSPENDED' && !first) { slow(gate); approvers = 1; first = runtime.resumeFromCheckpoint(event.checkpointId, 'proof', { workloadToken: 'tok' }); } });
  assert.equal((await routines.fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' })).status, 'suspended');
  recorded(); assert.equal((await first).status, 'suspended');
  assert.deepEqual((await store.listPending()).map(item => item.approvalId), ['ap-2'], 'the second approval replaced the first');
  approvers = 2; for (const item of await store.listPending()) await runtime.resumeFromCheckpoint(item.checkpointId, 'proof', { workloadToken: 'tok' });
  assert.equal(paid, 1); assert.equal(runtime.suspensionGuards.size + runtime.toolGuards.size, 0);
});

test('a routine that is still recording its suspension does not remove the guard that closes a skill approval before a payment', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'guards-')); t.after(() => rm(dir, { recursive: true, force: true }));
  let release; const gate = new Promise(resolve => { release = resolve; }); let recorded; const fired = new Promise(resolve => { recorded = resolve; }); let during; let checkpointId; let resumed; let models = 0;
  const url = await kognita(t, { chat: async body => { if (!usedTool(body) && ++models === 1) { release(); await fired; } return usedTool(body) ? done : callTool(); }, decide: body => body.toolName === 'skill.activate' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'skill-ap' } : { outcome: 'ALLOW' } });
  const { registry, skill } = payerSkill(); const { dispatcher, runtime, store } = system(url, { skillRegistry: registry, pay: async () => { during = (await store.get(checkpointId)).status; return 'paid'; } });
  const routineRegistry = new RoutineRegistry(); routineRegistry.register({ routineId: 'skilled', purpose: 'research', subject: 's', agentId: 'parent', profileHash: profile.profileHash, maxSteps: 4, model: 'm', skill, trigger: { type: 'event', eventName: 'go', schema: {} } });
  const routines = new RoutineRunner({ registry: routineRegistry, skills: registry, dispatcher, runtime, checkpointStore: store, approvalAdapter: adapter, dedupFilePath: join(dir, 'd.json') }); const slow = slowClaims(routines);
  const save = store.save.bind(store); store.save = async record => { const saved = await save(record); checkpointId = record.checkpointId; slow(gate); setTimeout(() => { resumed = runtime.resumeFromCheckpoint(checkpointId, 'proof', { workloadToken: 'tok' }); }, 5); return saved; };
  assert.equal((await routines.fire({ routineId: 'skilled', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' })).status, 'suspended');
  recorded(); assert.equal((await resumed).status, 'finished'); assert.equal(during, 'resumed', 'the approval closed before the payment');
});

for (const state of ['used', 'unreadable']) test(`a routine is not retryable when its next approval was saved, reported as failed and is ${state}`, async t => {
  let paid = 0; let asked = 0; const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.toolName === 'pay' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: `pay-${++asked}` } : { outcome: 'ALLOW' } });
  const pay = () => { paid++; return 'paid'; }; const { runner, store } = routineSystem(url, { type: 'event', eventName: 'go', schema: {} }, { pay }); const routines = runner();
  const other = system(url, { store, pay }).runtime; // another process that shares the store
  const save = store.save.bind(store); const get = store.get.bind(store);
  store.save = async record => { await save(record); if (state === 'used') await other.resumeFromCheckpoint(record.checkpointId, 'proof', { workloadToken: 'tok' }); else store.get = async () => { throw new Error('store unavailable'); }; throw new Error('timed out'); };
  const fire = () => routines.fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' });
  const first = await fire(); store.save = save; store.get = get;
  assert.deepEqual([first.status, first.retryable], ['failed', false]); await fire();
  assert.equal(asked, 1, 'the payment is not asked for again'); assert.equal(paid, state === 'used' ? 1 : 0);
});

for (const path of ['delegate', 'resumeChild']) test(`steps stay reserved when a child approval that was reported as failed is already in use (${path})`, async t => {
  let asked = 0; let running; let finish; const started = new Promise(resolve => { running = resolve; }); const gate = new Promise(resolve => { finish = resolve; }); const target = path === 'delegate' ? 'pay-1' : 'pay-2';
  const url = await kognita(t, { chat: async body => { const tools = body.messages.filter(message => message.role === 'tool').length; if (tools < (path === 'delegate' ? 1 : 2)) return callTool(); running(); await gate; return done; }, decide: body => body.toolName === 'pay' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: `pay-${++asked}` } : { outcome: 'ALLOW' } });
  const { runtime, dispatcher, store } = system(url); const runner = new DelegationRunner({ dispatcher, runtime }); const handle = liveParent(runtime); const elsewhere = system(url, { store }); const other = new DelegationRunner({ dispatcher: elsewhere.dispatcher, runtime: elsewhere.runtime });
  const resumeWith = (owner, item) => owner.resumeChild({ checkpointId: item.checkpointId, childWorkloadToken: 'child-token', approvalId: item.approvalId, approval: 'proof' }); let resumed;
  const save = store.save.bind(store); store.save = async record => { await save(record); if (record.approvalId !== target) return record; resumed = resumeWith(other, record); await started; throw new Error('timed out'); };
  const first = runner.delegate({ parentHandle: handle, child: childOf({ maxSteps: 4 }), ...tokens });
  if (path === 'delegate') await assert.rejects(first, /timed out/); else await assert.rejects(resumeWith(runner, await first), /timed out/);
  assert.equal(handle.remainingSteps, 2, 'the running child still holds its steps'); finish(); assert.equal((await resumed).status, 'finished');
});

for (const kind of ['run', 'delegated child', 'skill']) test(`an event listener can approve each approval of a ${kind} in turn, and an overlapping one is still refused`, async t => {
  let paid = 0; let asked = 0; const url = await kognita(t, { chat: body => body.messages.filter(message => message.role === 'tool').length < 2 ? callTool() : done, decide: body => body.toolName === 'skill.activate' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'skill-ap' } : body.toolName === 'pay' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: `pay-${++asked}` } : { outcome: 'ALLOW' } });
  const { registry, skill } = payerSkill(); const { runtime, dispatcher } = system(url, { skillRegistry: registry, pay: () => { paid++; return 'paid'; } }); const runner = new DelegationRunner({ dispatcher, runtime });
  let release; const gate = new Promise(resolve => { release = resolve; }); runtime.approvalAdapter = { ...adapter, verify: async request => { if (request.approvalId === 'pay-2') await gate; else await new Promise(resolve => setTimeout(resolve, 10)); return adapter.verify(request); } };
  const approve = event => kind === 'delegated child' ? runner.resumeChild({ checkpointId: event.checkpointId, childWorkloadToken: 'child-token', approvalId: event.approvalId, approval: 'proof' }) : runtime.resumeFromCheckpoint(event.checkpointId, 'proof', { workloadToken: 'parent-token' });
  const events = []; const approvals = []; runtime.events.subscribe(event => { if (event.type === 'APPROVAL_REQUIRED') { events.push(event); const approval = approve(event); approval.catch(() => {}); approvals.push(approval); } });
  if (kind === 'delegated child') await runner.delegate({ parentHandle: liveParent(runtime), child: childOf({ maxSteps: 4 }), ...tokens });
  else { const run = await runtime.run({ ...parentRun, ...(kind === 'skill' ? { skill } : {}) }); if (kind === 'skill') await runtime.resumeSkill(run.checkpointId, 'proof', { workloadToken: 'parent-token' }); }
  assert.equal((await approvals[0]).status, 'suspended');
  // The first resume has returned. The second one still holds the run while Kognita verifies it.
  const overlap = await Promise.race([approve(events[1]).then(result => result.status, error => error.message), new Promise(resolve => setTimeout(() => resolve('not refused'), 100))]);
  release(); assert.equal(overlap, 'Run already active'); assert.equal((await approvals[1]).status, 'finished'); assert.equal(paid, 2);
});

// Findings from the cumulative review of 27485cd.
// A process that stops leaves its claim timer behind; it must not keep the test process alive.
const stoppable = t => { const real = globalThis.setInterval; globalThis.setInterval = (...args) => real(...args).unref(); t.after(() => { globalThis.setInterval = real; }); };
const age = routines => routines.dedupStore.locked(store => { for (const item of Object.values(store.items)) if (item.claimedAt) item.claimedAt = new Date(0).toISOString(); }, true);
for (const trigger of ['ALLOW', 'HUMAN_APPROVAL']) for (const fault of ['crash', 'claim write']) for (const used of [false, true]) test(`a trigger does not start again when its next approval was saved but not recorded (trigger ${trigger}, ${fault}, ${used ? 'used' : 'open'})`, async t => {
  stoppable(t); const dir = await mkdtemp(join(tmpdir(), 'unrecorded-')); t.after(() => rm(dir, { recursive: true, force: true })); const dedupFilePath = join(dir, 'd.json');
  let paid = 0; let asked = 0; const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.approval ? { outcome: 'ALLOW' } : body.toolName === 'pay' ? { outcome: 'HUMAN_APPROVAL', approvalId: `pay-${++asked}` } : { outcome: trigger, approvalId: 'trigger-ap' } });
  const base = new InMemoryCheckpointStore(); const start = store => routineSystem(url, { type: 'event', eventName: 'go', schema: {} }, { store, pay: () => { paid++; return 'paid'; } });
  // The first process saves the payment approval. Then it stops, or it can no longer write its claim.
  let stopped; const saved = new Promise(resolve => { stopped = resolve; }); let routines; const fail = () => { stopped(); if (fault === 'crash') return new Promise(() => {}); routines.dedupStore.locked = async () => { throw new Error('disk full'); }; };
  const store = Object.create(base); store.save = async record => { await base.save(record); if (record.toolName === 'pay') await fail(); return record; }; store.handoff = async (id, resolution, record) => { await base.handoff(id, resolution, record); await fail(); return record; };
  const fire = runner => runner.fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' });
  routines = start(store).runner({ dedupFilePath }); const first = fire(routines).then(result => trigger === 'ALLOW' ? result : routines.resumeTrigger(result.checkpointId, { workloadToken: 'tok', approval: 'proof' })); first.catch(() => {}); await saved; if (fault === 'claim write') await first.catch(() => {});
  // Another process gets the same trigger after the claim is stale.
  const other = start(base); const next = other.runner({ dedupFilePath }); await age(next);
  const [card] = await base.listPending(); const approve = async () => { for (const item of await base.listPending()) await other.runtime.resumeFromCheckpoint(item.checkpointId, 'proof', { workloadToken: 'tok' }); };
  if (used) await approve();
  const again = await fire(next); assert.deepEqual([again.status, again.checkpointId], used ? ['blocked', undefined] : ['suspended', card.checkpointId]);
  await approve(); assert.equal(asked, 1, 'the payment is asked for once'); assert.equal(paid, 1);
});

test('a trigger can start again when its process stopped before its next approval was saved', async t => {
  stoppable(t); const dir = await mkdtemp(join(tmpdir(), 'unsaved-')); t.after(() => rm(dir, { recursive: true, force: true })); const dedupFilePath = join(dir, 'd.json');
  let paid = 0; const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.toolName === 'pay' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap' } : { outcome: 'ALLOW' } });
  const base = new InMemoryCheckpointStore(); const start = store => routineSystem(url, { type: 'event', eventName: 'go', schema: {} }, { store, pay: () => { paid++; return 'paid'; } }); let stopped; const crashed = new Promise(resolve => { stopped = resolve; });
  const store = Object.create(base); store.save = () => { stopped(); return new Promise(() => {}); }; const fire = runner => runner.fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' });
  fire(start(store).runner({ dedupFilePath })).catch(() => {}); await crashed; const other = start(base); const next = other.runner({ dedupFilePath }); await age(next);
  const again = await fire(next); assert.equal(again.status, 'suspended'); await other.runtime.resumeFromCheckpoint(again.checkpointId, 'proof', { workloadToken: 'tok' }); assert.equal(paid, 1);
});

test('a trigger whose approval was saved but not recorded does not ask again while that approval is resumed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'trigger-')); t.after(() => rm(dir, { recursive: true, force: true }));
  let asked = 0; let paid = 0; const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.toolName === 'routine.trigger' ? { outcome: 'HUMAN_APPROVAL', approvalId: `trigger-${++asked}` } : { outcome: 'ALLOW' } });
  const { runner, store } = routineSystem(url, { type: 'event', eventName: 'go', schema: {} }, { pay: () => { paid++; return 'paid'; } }); const routines = runner({ dedupFilePath: join(dir, 'd.json') }); const fire = () => routines.fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' });
  const save = store.save.bind(store); const { dedupStore } = routines; const locked = dedupStore.locked; store.save = async record => { await save(record); dedupStore.locked = async () => { throw new Error('disk full'); }; return record; };
  await assert.rejects(fire(), /disk full/); dedupStore.locked = locked; store.save = save; await age(routines);
  const [card] = await store.listPending(); const claim = store.claimResuming.bind(store); let release; const gate = new Promise(resolve => { release = resolve; }); let claimed; const claiming = new Promise(resolve => { claimed = resolve; });
  store.claimResuming = async id => { const record = await claim(id); claimed(); await gate; return record; };
  const resumed = routines.resumeTrigger(card.checkpointId, { workloadToken: 'tok', approval: 'proof' }); await claiming;
  assert.equal((await fire()).checkpointId, card.checkpointId); release(); assert.equal((await resumed).status, 'fired'); assert.equal(paid, 1); assert.equal((await store.listPending()).length, 0);
});

// A child skill approval whose attempt used one of its three steps and then failed to save the next approval.
async function failedAttempt(t) {
  let asked = 0; const url = await kognita(t, { chat: () => callTool(), decide: body => body.toolName === 'skill.activate' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'skill-ap' } : body.toolName === 'pay' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: `pay-${++asked}` } : { outcome: 'ALLOW' } });
  const { registry, skill } = payerSkill(); const { runtime, dispatcher, store } = system(url, { skillRegistry: registry }); const runner = new DelegationRunner({ dispatcher, runtime }); const handle = liveParent(runtime);
  const { checkpointId, approvalId } = await runner.delegate({ parentHandle: handle, child: childOf({ skill }), ...tokens }); const input = { checkpointId, approvalId, approval: 'proof', childWorkloadToken: 'child-token' };
  const attempt = async () => { const handoff = store.handoff; store.handoff = async () => { throw new Error('store down'); }; await assert.rejects(runner.resumeChild(input), /store down/); store.handoff = handoff; };
  return { url, registry, runtime, dispatcher, store, runner, handle, input, attempt };
}
for (const close of ['deny', 'expire']) test(`a parent does not get back steps that a failed attempt used while the approval was being closed (${close})`, async t => {
  const { store, runtime, runner, handle, input, attempt } = await failedAttempt(t); const inbox = new ApprovalInbox({ checkpointStore: store, runtime, delegationRunner: runner, approvalAdapter: { ...adapter, decide: async request => { await attempt(); return { ...request, accepted: true }; } } });
  assert.equal(handle.remainingSteps, 3);
  if (close === 'deny') await inbox.decide(input.checkpointId, { decision: 'deny' }, { name: 'Pat' });
  else { const get = store.get.bind(store); store.get = async id => { const record = await get(id); store.get = get; await attempt(); store.items[id].expiresAt = record.expiresAt = new Date(0).toISOString(); return record; }; await inbox.get(input.checkpointId); }
  assert.equal(handle.remainingSteps, 5, 'one of six steps is used');
});

test('a child skill approval counts the steps of an attempt that failed in another process while it was verified', async t => {
  const { url, registry, store, input, attempt } = await failedAttempt(t); const other = system(url, { store, skillRegistry: registry }); let tried = false; const calls = [];
  other.runtime.events.subscribe(event => { if (event.type === 'RUN_STARTED') calls.push(event); });
  other.runtime.approvalAdapter = { ...adapter, verify: async request => { if (!tried) { tried = true; await attempt(); } return adapter.verify(request); } };
  const result = await new DelegationRunner(other).resumeChild(input); assert.equal(result.status, 'suspended'); assert.equal(calls.length, 1);
  assert.equal((await store.get(result.checkpoint.checkpointId)).resumePayload.state.maxSteps, 2, 'two of three steps are left');
});

test('a delegation is not resumed on steps that another attempt used while Kognita verified it', async t => {
  const url = await kognita(t, { decide: body => body.toolName === 'agent.delegate' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'del-ap' } : { outcome: 'ALLOW' } }); const { runtime, dispatcher, store } = system(url); let models = 0; runtime.events.subscribe(event => { if (event.type === 'RUN_STARTED') models++; });
  let used = false; const runner = new DelegationRunner({ dispatcher, runtime, approvalAdapter: { ...adapter, verify: async request => { if (!used) { used = true; await store.claimResuming(checkpointId); await store.releaseResuming(checkpointId, { spentSteps: 1 }); } return adapter.verify(request); } } });
  const { checkpointId } = await runner.delegate({ parentHandle: liveParent(runtime), child: childOf(), ...tokens }); const input = { checkpointId, approvalId: 'del-ap', approval: 'proof', ...tokens };
  await assert.rejects(runner.resumeDelegation(input), /Checkpoint state conflict/); assert.equal(models, 0); assert.equal((await store.get(checkpointId)).status, 'approved');
  assert.equal((await runner.resumeDelegation(input)).status, 'delegated');
});

// Finding from the cumulative review of 1936466.
for (const point of ['before the approval is saved', 'after the other process looked for it']) test(`a process that was paused while it saved a routine approval does not leave a second one (${point})`, async t => {
  stoppable(t); const dir = await mkdtemp(join(tmpdir(), 'paused-')); t.after(() => rm(dir, { recursive: true, force: true })); const dedupFilePath = join(dir, 'd.json');
  let asked = 0; let paid = 0; const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.toolName === 'pay' && !body.approval ? { outcome: 'HUMAN_APPROVAL', approvalId: `pay-${++asked}` } : { outcome: 'ALLOW' } });
  const base = new InMemoryCheckpointStore(); const start = store => routineSystem(url, { type: 'event', eventName: 'go', schema: {} }, { store, pay: () => { paid++; return 'paid'; } });
  let paused; const pausing = new Promise(resolve => { paused = resolve; }); let wake; const awake = new Promise(resolve => { wake = resolve; });
  const store = Object.create(base); store.save = async record => { paused(); await awake; return base.save(record); }; const fire = runner => runner.fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' });
  const slow = start(store).runner({ dedupFilePath }); const first = fire(slow); await pausing; const other = start(base); const next = other.runner({ dedupFilePath }); await age(next); let result;
  if (point.startsWith('before')) { assert.equal((await fire(next)).status, 'suspended'); wake(); result = await first; assert.equal(result.status, 'failed'); assert.equal(result.checkpointId, undefined); }
  // The other process finds no approval. Then this one wakes and saves it, and has not yet recorded that it is suspended.
  else {
    const locked = slow.dedupStore.locked.bind(slow.dedupStore); let writes = 0; let renewed; const renewal = new Promise(resolve => { renewed = resolve; }); let go; const gate = new Promise(resolve => { go = resolve; });
    slow.dedupStore.locked = async (fn, write) => { if (write && ++writes === 2) { renewed(); await gate; } return locked(fn, write); };
    const seen = Object.create(base); other.runtime.checkpointStore = seen; seen.get = async id => { const record = await base.get(id); wake(); await Promise.race([renewal, first]); return record; };
    assert.equal((await fire(next)).status, 'blocked'); other.runtime.checkpointStore = base; go(); assert.equal((await first).status, 'suspended');
  }
  const cards = await base.listPending(); assert.equal(cards.length, 1, 'one approval is open'); await other.runtime.resumeFromCheckpoint(cards[0].checkpointId, 'proof', { workloadToken: 'tok' }); assert.equal(paid, 1);
  assert.equal((await fire(next)).status, 'blocked'); assert.equal((await base.listPending()).length, 0);
});

test('a trigger approval that a paused process saved late does not start a routine that another approval started', async t => {
  stoppable(t); const dir = await mkdtemp(join(tmpdir(), 'late-')); t.after(() => rm(dir, { recursive: true, force: true })); const dedupFilePath = join(dir, 'd.json');
  let triggers = 0; let asked = 0; const url = await kognita(t, { chat: () => callTool(), decide: body => body.toolName === 'routine.trigger' ? { outcome: 'HUMAN_APPROVAL', approvalId: `trigger-${++triggers}` } : { outcome: 'HUMAN_APPROVAL', approvalId: `pay-${++asked}` } });
  const base = new InMemoryCheckpointStore(); const start = store => routineSystem(url, { type: 'event', eventName: 'go', schema: {} }, { store }); const fire = runner => runner.fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' });
  let paused; const pausing = new Promise(resolve => { paused = resolve; }); let wake; const awake = new Promise(resolve => { wake = resolve; }); const slow = Object.create(base); slow.save = async record => { paused(); await awake; return base.save(record); };
  const first = fire(start(slow).runner({ dedupFilePath })); await pausing;
  // The other process starts the routine and stops just after it saved the payment approval.
  let stopped; const stop = new Promise(resolve => { stopped = resolve; }); const store = Object.create(base); store.handoff = async (...args) => { await base.handoff(...args); stopped(); return new Promise(() => {}); };
  const other = start(store).runner({ dedupFilePath }); await age(other); const second = await fire(other); other.resumeTrigger(second.checkpointId, { workloadToken: 'tok', approval: 'proof' }).catch(() => {}); await stop;
  wake(); const late = await first; assert.notEqual(late.checkpointId, second.checkpointId);
  await assert.rejects(start(base).runner({ dedupFilePath }).resumeTrigger(late.checkpointId, { workloadToken: 'tok', approval: 'proof' }), /already ran/); assert.equal(asked, 1, 'the payment is asked for once'); assert.equal((await base.listPending()).length, 1);
});

test('a run does not call a tool outside its allowlist', async t => {
  let paid = 0; const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool() }); const { runtime } = system(url, { pay: () => { paid++; return 'paid'; } });
  await assert.rejects(runtime.run({ messages: [], model: 'm', allowedTools: [] }), /Tool outside run allowlist/); assert.equal(paid, 0);
});

// Findings from the cumulative review of 2a79fa2: a process that took over a trigger could still meet the approval of the paused one.
for (const [name, trigger, stores, then] of [['stops right after saving it', 'ALLOW', 'atomic', 'stop'], ['can no longer write its claim', 'ALLOW', 'atomic', 'fail'], ['uses a store without handoff', 'HUMAN_APPROVAL', 'nohandoff'], ['uses a separate store for triggers', 'HUMAN_APPROVAL', 'separate']]) test(`a paused process cannot save its approval after another one took over the trigger, also when it ${name}`, async t => {
  stoppable(t); const dir = await mkdtemp(join(tmpdir(), 'replaced-')); t.after(() => rm(dir, { recursive: true, force: true })); const dedupFilePath = join(dir, 'd.json'); let asked = 0; let paid = 0;
  const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.approval || (body.toolName !== 'pay' && trigger === 'ALLOW') ? { outcome: 'ALLOW' } : { outcome: 'HUMAN_APPROVAL', approvalId: `ap-${++asked}` } });
  const base = new InMemoryCheckpointStore(); const triggers = stores === 'separate' ? new InMemoryCheckpointStore() : base; let paused; const pausing = new Promise(resolve => { paused = resolve; }); let wake; const awake = new Promise(resolve => { wake = resolve; }); let stopped; const stop = new Promise(resolve => { stopped = resolve; }); let slow;
  const start = pause => { const store = Object.create(base); if (stores === 'nohandoff') store.handoff = undefined; if (pause) store.save = async record => { if (record.toolName !== 'pay') return base.save(record); paused(); await awake; await base.save(record); if (then === 'stop') { stopped('stopped'); return new Promise(() => {}); } if (then === 'fail') slow.dedupStore.locked = async () => { throw new Error('disk full'); }; return record; };
    const { runtime, runner } = routineSystem(url, { type: 'event', eventName: 'go', schema: {} }, { store, pay: () => { paid++; return 'paid'; } }); const routines = runner({ dedupFilePath, checkpointStore: triggers === base ? store : triggers });
    return { routines, fire: () => routines.fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' }), use: item => item.toolName === 'routine.trigger' ? routines.resumeTrigger(item.checkpointId, { workloadToken: 'tok', approval: 'proof' }) : runtime.resumeFromCheckpoint(item.checkpointId, 'proof', { workloadToken: 'tok' }) }; };
  const open = async () => [...await base.listPending(), ...(triggers === base ? [] : await triggers.listPending())]; const first = start(true); slow = first.routines; const next = start(false);
  const running = first.fire().then(async result => trigger === 'ALLOW' ? result : first.use((await open())[0])); running.catch(() => {}); await pausing; await age(next.routines); assert.equal((await next.fire()).status, 'suspended');
  wake(); assert.notEqual((await Promise.race([running, stop])).status, 'suspended');
  for (let items; (items = await open()).length;) { assert.equal(items.length, 1, 'one approval is open'); await next.use(items[0]); }
  assert.equal(paid, 1); assert.equal((await next.fire()).status, 'blocked'); assert.equal((await open()).length, 0);
});

test('a second delivery does not disturb a live process that is about to save its approval', async t => {
  stoppable(t); const dir = await mkdtemp(join(tmpdir(), 'live-')); t.after(() => rm(dir, { recursive: true, force: true })); const dedupFilePath = join(dir, 'd.json');
  const url = await kognita(t, { chat: () => callTool(), decide: body => body.toolName === 'pay' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-1' } : { outcome: 'ALLOW' } }); const base = new InMemoryCheckpointStore(); let paused; const pausing = new Promise(resolve => { paused = resolve; }); let wake; const awake = new Promise(resolve => { wake = resolve; });
  const store = Object.create(base); store.save = async record => { paused(); await awake; return base.save(record); }; const fire = item => routineSystem(url, { type: 'event', eventName: 'go', schema: {} }, { store: item }).runner({ dedupFilePath }).fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' });
  const first = fire(store); await pausing; assert.equal((await fire(base)).status, 'blocked'); wake(); assert.equal((await first).status, 'suspended'); assert.equal((await base.listPending()).length, 1);
});

test('a late trigger approval does not start a routine that another process started without one', async t => {
  stoppable(t); const dir = await mkdtemp(join(tmpdir(), 'late-')); t.after(() => rm(dir, { recursive: true, force: true })); const dedupFilePath = join(dir, 'd.json'); let trigger = 'HUMAN_APPROVAL'; let asked = 0;
  const url = await kognita(t, { chat: () => callTool(), decide: body => body.toolName === 'pay' ? { outcome: 'HUMAN_APPROVAL', approvalId: `pay-${++asked}` } : { outcome: trigger, approvalId: 'trigger-1' } }); const base = new InMemoryCheckpointStore(); const start = store => routineSystem(url, { type: 'event', eventName: 'go', schema: {} }, { store }).runner({ dedupFilePath }); const fire = runner => runner.fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' });
  let paused; const pausing = new Promise(resolve => { paused = resolve; }); let wake; const awake = new Promise(resolve => { wake = resolve; }); const slow = Object.create(base); slow.save = async record => { paused(); await awake; return base.save(record); }; const first = fire(start(slow)); await pausing;
  // Kognita now allows the trigger, and the other process stops just after it saved the payment approval.
  trigger = 'ALLOW'; let stopped; const stop = new Promise(resolve => { stopped = resolve; }); const store = Object.create(base); store.save = async record => { await base.save(record); stopped(); return new Promise(() => {}); }; const other = start(store); await age(other); fire(other).catch(() => {}); await stop;
  wake(); const late = await first; await assert.rejects(start(base).resumeTrigger(late.checkpointId, { workloadToken: 'tok', approval: 'proof' }), /already ran/); assert.equal(asked, 1); assert.deepEqual((await base.listPending()).map(item => item.toolName), ['pay']);
});

// Findings from the cumulative review of 713f817.
for (const crash of [false, true]) test(`a late trigger approval still starts the routine when the new claim names no approval yet${crash ? ', also when that process stops' : ''}`, async t => {
  stoppable(t); const dir = await mkdtemp(join(tmpdir(), 'adopt-')); t.after(() => rm(dir, { recursive: true, force: true })); const dedupFilePath = join(dir, 'd.json'); let paid = 0;
  const url = await kognita(t, { chat: body => usedTool(body) ? done : callTool(), decide: body => body.toolName === 'routine.trigger' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'trigger-ap' } : { outcome: 'ALLOW' } });
  const base = new InMemoryCheckpointStore(); const start = store => routineSystem(url, { type: 'event', eventName: 'go', schema: {} }, { store, pay: () => { paid++; return 'paid'; } }).runner({ dedupFilePath }); const fire = runner => runner.fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' });
  let paused; const pausing = new Promise(resolve => { paused = resolve; }); let wake; const awake = new Promise(resolve => { wake = resolve; }); const slow = Object.create(base); slow.save = async record => { paused(); await awake; return base.save(record); }; const first = fire(start(slow)); await pausing;
  // The other process has claimed the trigger, and looks for an open approval just after the paused one saved its own.
  let lists = 0; let stopped; const stop = new Promise(resolve => { stopped = resolve; }); const store = Object.create(base); store.listPending = async (...args) => { if (++lists === 2) { wake(); await first; if (crash) { stopped(); return new Promise(() => {}); } } return base.listPending(...args); };
  const other = start(store); await age(other); const second = fire(other); await (crash ? stop : second); const { checkpointId } = await first; if (!crash) assert.equal((await second).checkpointId, checkpointId);
  assert.equal((await start(base).resumeTrigger(checkpointId, { workloadToken: 'tok', approval: 'proof' })).status, 'fired'); assert.equal(paid, 1); assert.equal((await fire(start(base))).status, 'blocked'); assert.equal(paid, 1);
});

test('taking over a trigger works with a store that insists on every required checkpoint field', async t => {
  stoppable(t); const dir = await mkdtemp(join(tmpdir(), 'fields-')); t.after(() => rm(dir, { recursive: true, force: true })); const dedupFilePath = join(dir, 'd.json');
  const url = await kognita(t, { chat: () => callTool(), decide: body => body.toolName === 'pay' ? { outcome: 'HUMAN_APPROVAL', approvalId: 'pay-ap' } : { outcome: 'ALLOW' } }); const base = new InMemoryCheckpointStore(); const strict = Object.create(base);
  strict.save = async record => { for (const key of ['checkpointId', 'runId', 'sessionId', 'agentId', 'approvalId', 'decisionId', 'evidenceId', 'toolName', 'evolveLevel', 'evolveWording', 'status', 'createdAt', 'updatedAt']) assert.equal(typeof record[key], 'string', key); return base.save(record); };
  const start = store => routineSystem(url, { type: 'event', eventName: 'go', schema: {} }, { store }).runner({ dedupFilePath }); const fire = runner => runner.fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' });
  let stopped; const stop = new Promise(resolve => { stopped = resolve; }); const dying = Object.create(strict); dying.save = () => { stopped(); return new Promise(() => {}); }; fire(start(dying)).catch(() => {}); await stop;
  const next = start(strict); await age(next); assert.equal((await fire(next)).status, 'suspended'); assert.equal((await base.listPending()).length, 1);
});

test('inbox cards for skills, routines and delegations carry the EVOLVE wording and level', async t => {
  let ask; const url = await kognita(t, { decide: body => body.toolName === ask ? { outcome: 'HUMAN_APPROVAL', approvalId: 'ap' } : { outcome: 'ALLOW' } }); const { registry, skill } = payerSkill();
  const card = async (toolName, start) => { ask = toolName; const { runtime, dispatcher, store } = system(url, { skillRegistry: registry }); await start(runtime, dispatcher, store); const [item] = await new ApprovalInbox({ checkpointStore: store, approvalAdapter: adapter, runtime }).list(); assert.deepEqual([item.toolName, item.evolveWording, item.evolveLevel], [toolName, 'Ask first', 'Act with approval']); };
  await card('skill.activate', runtime => runtime.run({ messages: [], model: 'm', workloadToken: 'tok', purpose: 'research', skill }));
  await card('agent.delegate', (runtime, dispatcher) => new DelegationRunner({ dispatcher, runtime }).delegate({ parentHandle: liveParent(runtime), child: childOf(), ...tokens }));
  await card('routine.trigger', (runtime, dispatcher, store) => { const routines = new RoutineRegistry(); routines.register({ ...minute, trigger: { type: 'event', eventName: 'go', schema: {} } }); return new RoutineRunner({ registry: routines, dispatcher, runtime, checkpointStore: store, approvalAdapter: adapter }).fire({ routineId: 'min', triggerId: 't', eventName: 'go', payload: {}, workloadToken: 'tok' }); });
});

test('failed handoff after a local handler acted cannot reopen its claim', async t => {
  const url = await kognita(t, { chat: () => callTool(), decide: body => body.approval
    ? { outcome: 'ALLOW' } : { outcome: 'HUMAN_APPROVAL', approvalId: 'first' } });
  let calls = 0;
  const { runtime, store } = system(url, { pay() {
    calls++;
    throw Object.assign(new Error('hold'), { governanceOutcome: 'HUMAN_APPROVAL', approvalId: 'next' });
  } });
  const { checkpoint: { checkpointId } } = await runtime.run({ messages: [], model: 'm' });
  store.handoff = async () => { throw new Error('handoff failed'); };
  await assert.rejects(runtime.resumeFromCheckpoint(checkpointId, 'proof'), /handoff failed/);
  await assert.rejects(runtime.resumeFromCheckpoint(checkpointId, 'proof'));
  assert.equal(calls, 1);
});
