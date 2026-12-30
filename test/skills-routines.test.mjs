import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { SkillRegistry, computeSkillHash, RoutineRegistry, RoutineRunner, DelegationRunner, GovernedToolDispatcher, GovernedRuntime, KognitaGatewayClient, createEnvironmentProfile } from '../src/index.js';

async function withParent(runtime, parent, fn) {
  const complete = runtime.gateway.complete;
  runtime.gateway.complete = async () => { await fn(runtime.getActiveRunHandle(parent.runId)); return { decisionId:'d', evidenceId:'e', citations:['c'], choices:[{ message:{ role:'assistant', content:'done' } }] }; };
  try { await runtime.run({ ...parent, messages:[], model:'parent', maxSteps:runtime.manifest.stepCap, workloadToken:'credential-value' }); } finally { runtime.gateway.complete = complete; }
}

test('skills, routine triggers and delegation pass through decisions and attenuate authority', async () => {
  let outcome = 'ALLOW'; const requests = [];
  const server = http.createServer(async (req,res) => { let body = ''; for await (const chunk of req) body += chunk; requests.push({ body: JSON.parse(body), auth: req.headers.authorization }); res.setHeader('content-type','application/json'); res.end(JSON.stringify(req.url.includes('/chat/') ? { choices: [{ message: { role: 'assistant', content: 'done' } }], decisionId:'d', evidenceId:'e', citations:['c'] } : { outcome, decisionId:'d', evidenceId:'e', citations:['c'] })); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const dispatcher = new GovernedToolDispatcher({ proxyUrl: `http://127.0.0.1:${server.address().port}` });
    const skills = new SkillRegistry(); const manifest = { name:'reader', version:'1.0.0', instructions:'Read', declaredTools:['read'], declaredPermissions:{ purpose:'work', scopes:['read'], entitlements:['one'] } }; const skill = { ...manifest, sha256: computeSkillHash(manifest) };
    assert.equal(computeSkillHash({ ...manifest, metadata: { z:1, a:2 } }), computeSkillHash({ ...manifest, metadata: { a:2, z:1 } }));
    assert.ok(Object.isFrozen(skills.register(skill).declaredTools)); assert.throws(() => skills.register(skill));
    for (const version of ['latest','^1.0.0','*']) assert.throws(() => skills.register({ ...skill, version }));
    assert.throws(() => skills.resolve('reader','1.0.0','0'.repeat(64)));
    const context = { runId:'r', agentId:'a', workloadToken:'credential-value', purpose:'work', scopes:['read'], entitlements:['one'] };
    assert.equal((await skills.activate({ name:'reader', version:'1.0.0', sha256: skill.sha256, context, allowedTools:['read'], dispatcher })).status,'activated');
    await assert.rejects(skills.activate({ name:'reader', version:'1.0.0', sha256: skill.sha256, context, allowedTools:[], dispatcher }));
    await assert.rejects(skills.activate({ name:'reader', version:'1.0.0', sha256: skill.sha256, context:{ ...context, purpose:'other' }, allowedTools:['read'], dispatcher }));
    const registry = new RoutineRegistry();     registry.register({ routineId:'job', purpose:'work', subject:'s', agentId:'a', profileHash:'p', maxSteps:2, model:'m', scopes:['read'], entitlements:['one'], trigger:{ type:'event', eventName:'event', schema:{ value:'string' } }, skill:{ name:'reader', version:'1.0.0', sha256:skill.sha256 } });
    registry.register({ routineId:'timer', purpose:'work', subject:'s', agentId:'a', profileHash:'p', maxSteps:2, model:'m', trigger:{ type:'schedule', intervalMs:1000 } });
    let runs = 0; const routineRuntime = new GovernedRuntime({ manifest:{ agentId:'a', useCase:'work', authorityLevel:'Draft', stepCap:2 }, gateway:new KognitaGatewayClient({ gatewayUrl:`http://127.0.0.1:${server.address().port}` }), dispatcher, skillRegistry:skills }); routineRuntime.run = async () => { runs++; return { ok:true }; }; const runner = new RoutineRunner({ registry, skills, dispatcher, runtime:routineRuntime });
    const firing = { routineId:'job', triggerId:'1', eventName:'event', payload:{ value:'yes' }, workloadToken:'credential-value' };
    assert.equal((await runner.fire(firing)).status,'fired'); const duplicate = await runner.fire(firing); assert.equal(duplicate.status,'blocked'); assert.equal(duplicate.reason,'Duplicate trigger'); assert.equal(runs,1);
    for (const denial of ['DENY','ESCALATE','HUMAN_APPROVAL']) { outcome = denial; assert.notEqual((await runner.fire({ ...firing, triggerId:denial })).status,'fired'); }
    outcome = 'ALLOW'; assert.equal((await runner.fire({ ...firing, triggerId:'missing', workloadToken:undefined })).status,'blocked'); assert.equal(runs,1);
    const profile = createEnvironmentProfile({ workspaceRoot: process.cwd() });
    dispatcher.register('read', () => 'ok', profile.profileHash);
    const runtime = new GovernedRuntime({ manifest:{ agentId:'a', useCase:'work', authorityLevel:'Draft', stepCap:10 }, gateway:new KognitaGatewayClient({ gatewayUrl:`http://127.0.0.1:${server.address().port}` }), dispatcher });
    const authority = { agentId:'a', allowedTools:['read'], scopes:['read'], entitlements:['one'], permissions:['view'], purpose:'work', subject:'s', profileHash:profile.profileHash, sandboxProfile:profile };
    const parent = { ...authority, runId:'parent', sessionId:'session', decisionId:'pd', evidenceId:'pe', remainingSteps:2 };
    const child = { ...authority, agentId:'child', maxSteps:1, messages:[], model:'m' };
    const delegation = new DelegationRunner({ dispatcher, runtime });
    const realComplete = runtime.gateway.complete.bind(runtime.gateway);
    await withParent(runtime, parent, async parentHandle => {
    runtime.gateway.complete = realComplete;
    const result = await delegation.delegate({ parentHandle, child, workloadToken:'credential-value', childWorkloadToken:'child-credential' }); assert.equal(result.status,'delegated'); assert.equal(result.lineage.parentRunId,'parent'); assert.equal(result.lineage.parentEvidenceId,'pe'); assert.ok(!JSON.stringify(result).includes('credential-value'));
    await assert.rejects(delegation.delegate({ parentHandle, child:{ ...child, allowedTools:['write'] }, workloadToken:'credential-value' }));
    await assert.rejects(delegation.delegate({ parentHandle, child:{ ...child, maxSteps:30 }, workloadToken:'credential-value' }));
    for (const denial of ['DENY','ESCALATE']) { outcome = denial; assert.notEqual((await delegation.delegate({ parentHandle, child, workloadToken:'credential-value', childWorkloadToken:'child-credential' })).status,'delegated'); }
    });
    assert.ok(requests.every(r => !JSON.stringify(r.body).includes('credential-value'))); assert.ok(requests.filter(r => r.body.toolName).every(r => r.auth === 'Bearer credential-value'));
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('file-backed routine claims survive a new runner', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'kontexa-dedup-'));
  const server = http.createServer(async (req, res) => { for await (const chunk of req) { void chunk; } res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ outcome: 'ALLOW', decisionId: 'd', evidenceId: 'e', citations: ['c'] })); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const registry = new RoutineRegistry();
    registry.register({ routineId: 'timer', purpose: 'work', subject: 's', agentId: 'a', profileHash: 'p', maxSteps: 1, model: 'm', trigger: { type: 'schedule', intervalMs: 1000 } });
    const dispatcher = new GovernedToolDispatcher({ proxyUrl: `http://127.0.0.1:${server.address().port}` });
    let runs = 0;
    const runtime = new GovernedRuntime({ manifest:{ agentId:'a', useCase:'work', authorityLevel:'Draft', stepCap:1 }, gateway:new KognitaGatewayClient({ gatewayUrl:`http://127.0.0.1:${server.address().port}` }), dispatcher }); runtime.run = async () => { runs++; }; const config = { now: () => Date.parse(input.scheduledAt), registry, dispatcher, dedupFilePath: join(dir, 'claims.json'), runtime };
    const input = { routineId: 'timer', scheduledAt: new Date().toISOString(), workloadToken: 'credential' };
    assert.equal((await new RoutineRunner(config).fire(input)).status, 'fired');
    assert.equal((await new RoutineRunner(config).fire(input)).status, 'blocked');
    assert.equal(runs, 1);
  } finally { await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); }
});

test('skill pinning, integrity, immutability and activation decisions', async () => {
  const base = { name:'reader', version:'1.0.0', instructions:'Read', declaredTools:['read'], declaredPermissions:{ purpose:'work', scopes:['read'], entitlements:['one'] } };
  const registry = new SkillRegistry();
  for (const version of ['latest', '*', '^1.0.0', '~1.0.0']) assert.throws(() => registry.register({ ...base, version, sha256:computeSkillHash({ ...base, version }) }));
  assert.throws(() => registry.register({ ...base, sha256:'0'.repeat(64) }), /hash/);
  const skill = registry.register({ ...base, sha256:computeSkillHash(base) });
  assert.throws(() => { skill.declaredTools.push('write'); });
  assert.throws(() => registry.register(skill), /Duplicate/);
  assert.throws(() => registry.resolve('reader','1.0.0','0'.repeat(64)), /hash/);
  let outcome = 'DENY';
  const server = http.createServer(async (req,res) => { for await (const chunk of req) void chunk; res.end(JSON.stringify({ outcome, decisionId:'d', evidenceId:'e', citations:['c'] })); });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  try {
    const dispatcher = new GovernedToolDispatcher({ proxyUrl:`http://127.0.0.1:${server.address().port}` });
    const input = { name:'reader', version:'1.0.0', sha256: skill.sha256, context:{ runId:'r', agentId:'a', workloadToken:'credential', purpose:'work', scopes:['read'], entitlements:['one'] }, allowedTools:['read'], dispatcher };
    for (outcome of ['DENY','ESCALATE','HUMAN_APPROVAL']) assert.notEqual((await registry.activate(input)).status,'activated');
    for (const context of [{ ...input.context, scopes:[] }, { ...input.context, entitlements:[] }, { ...input.context, purpose:'other' }]) await assert.rejects(registry.activate({ ...input, context }));
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('delegation rejects widened sandbox and authority and cannot use legacy callback', async () => {
  const profile = createEnvironmentProfile({ workspaceRoot:process.cwd(), allowedHosts:['example.test'], allowedCommands:['node'], timeoutMs:1000 });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl:'http://127.0.0.1:1' });
  const runtime = new GovernedRuntime({ manifest:{ agentId:'a', useCase:'work', authorityLevel:'Draft', stepCap:3 }, gateway:new KognitaGatewayClient({ gatewayUrl:'http://127.0.0.1:1' }), dispatcher });
  assert.throws(() => new DelegationRunner({ dispatcher, run:() => {} }));
  const runner = new DelegationRunner({ dispatcher, runtime, maxDelegationDepth:1 });
  const authority = { agentId:'a', purpose:'work', subject:'s', allowedTools:[], scopes:['s'], entitlements:['e'], permissions:['p'], sandboxProfile:profile, profileHash:profile.profileHash };
  const parent = { ...authority, runId:'r', sessionId:'s', decisionId:'d', evidenceId:'e', remainingSteps:2 };
  const child = { ...authority, agentId:'child', maxSteps:1, model:'m', messages:[] };
  await withParent(runtime, parent, async parentHandle => {
  for (const change of [{ allowedTools:['x'] }, { scopes:['x'] }, { entitlements:['x'] }, { permissions:['x'] }, { purpose:'x' }, { subject:'x' }, { maxSteps:3 }]) await assert.rejects(runner.delegate({ parentHandle, child:{ ...child, ...change }, workloadToken:'credential-value', childWorkloadToken:'child' }));
  await assert.rejects(runner.delegate({ parentHandle: { ...parentHandle, delegationDepth:1 }, child, workloadToken:'credential' }), /handle/);
  for (const change of [{ allowedHosts:['example.test','other.test'] }, { allowedCommands:['node','sh'] }, { timeoutMs:1001 }, { maxFileBytes:profile.maxFileBytes + 1 }, { readOnly:false }, { workspaceRoot:'/' }]) {
    const widened = createEnvironmentProfile({ ...profile, ...change });
    await assert.rejects(runner.delegate({ parentHandle, child:{ ...child, sandboxProfile:widened, profileHash:widened.profileHash }, workloadToken:'credential-value', childWorkloadToken:'child' }));
  }
  });
});
