import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FileCheckpointStore, InMemoryCheckpointStore, KognitaGatewayClient, GovernedToolDispatcher, GovernedRuntime, createApprovalInboxHandler } from '../src/index.js';

async function serve(handler) { const server = createServer(handler); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) }; }
async function jsonBody(req) { let data = ''; for await (const chunk of req) data += chunk; return JSON.parse(data || '{}'); }
function json(res, data, status = 200) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); }
const refs = { decisionId: 'd', evidenceId: 'e', citations: ['ref'] };
const manifest = { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 };
function runtime(url, store, onExecute = () => {}) { const dispatcher = new GovernedToolDispatcher({ proxyUrl: url, timeoutMs: 200 }); dispatcher.register('tool', onExecute); return new GovernedRuntime({ manifest, gateway: new KognitaGatewayClient({ gatewayUrl: url, timeoutMs: 200 }), dispatcher, checkpointStore: store }); }

test('durable suspension, verification, replay and failure handling', async () => {
  let completions = 0, verify = true, executed = 0;
  const server = await serve(async (req, res) => { const body = await jsonBody(req); if (req.url === '/v1/chat/completions') return json(res, { governance: refs, choices: [{ message: ++completions % 2 ? { role: 'assistant', tool_calls: [{ id: 'call', function: { name: 'tool', arguments: '{"x":1}' } }] } : { role: 'assistant', content: 'done' } }] }); if (req.url.endsWith('/verify')) return json(res, { approved: verify, approvalId: 'a', decisionId: 'd', evidenceId: 'e', runId: body.runId, agentId: body.agentId, toolName: body.toolName, argumentsHash: body.argumentsHash }); if (!body.approval) return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'a' }); return json(res, { ...refs, outcome: 'ALLOW', approval: { approved: true, approver: 'person', decisionId: 'd', evidenceId: 'e', runId: body.runId, agentId: body.agentId, toolName: body.toolName, argumentsHash: body.argumentsHash } }); });
  const dir = await mkdtemp(join(tmpdir(), 'kontexa-')); const path = join(dir, 'checkpoints.json');
  try {
    const a = runtime(server.url, new FileCheckpointStore(path));
    const suspended = await a.run({ model: 'm', messages: [], runId: 'run' });
    const id = suspended.checkpoint.checkpointId;
    const b = runtime(server.url, new FileCheckpointStore(path), () => ++executed);
    await assert.rejects(a.resume(suspended.checkpoint, { decisionId: 'd', evidenceId: 'e' }));
    verify = false; await assert.rejects(b.resumeFromCheckpoint(id, 'bad')); assert.equal(executed, 0);
    verify = true; const done = await b.resumeFromCheckpoint(id, 'proof'); assert.equal(done.status, 'finished'); assert.equal(executed, 1);
    await assert.rejects(b.resumeFromCheckpoint(id, 'proof'));
    const store = new FileCheckpointStore(path); const record = await store.get(id); assert.equal(record.status, 'resumed');
    record.checkpointId = 'expired'; record.status = 'pending'; record.expiresAt = '2000-01-01T00:00:00.000Z'; await store.save(record);
    await assert.rejects(b.resumeFromCheckpoint('expired', 'proof'), /expired/); assert.equal((await store.get('expired')).status, 'expired');
    record.checkpointId = 'offline'; record.expiresAt = null; await store.save(record);
    await server.close(); await assert.rejects(b.resumeFromCheckpoint('offline', 'proof')); assert.equal((await store.get('offline')).status, 'pending');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('approval inbox forwards decisions and escapes its HTML', async () => {
  let forwarded; const gateway = await serve(async (req, res) => { forwarded = await jsonBody(req); json(res, { accepted: true, approvalId: 'a', decision: forwarded.decision, decisionId: 'd', evidenceId: 'e', toolName: forwarded.toolName, argumentsHash: forwarded.argumentsHash }); });
  const store = new InMemoryCheckpointStore();
  const record = { checkpointId: 'id', runId: 'run', sessionId: 'session', agentId: '<script>alert(1)</script>', approvalId: 'a', decisionId: 'd', evidenceId: 'e', toolName: '<img src=x>', toolArgs: { '<secret>': 'hidden' }, evolveLevel: 'Draft', evolveWording: 'Ask first', status: 'pending', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), expiresAt: null, resumePayload: { state: { context: {} }, pending: { argumentsHash: 'hash' } } };
  await store.save(record); const options = { checkpointStore: store, gateway: new KognitaGatewayClient({ gatewayUrl: gateway.url }), authenticate: () => ({ name: 'Pat' }) }; const inbox = await serve(createApprovalInboxHandler(options)); options.origin = inbox.url;
  try {
    assert.equal((await fetch(`${inbox.url}/approvals/id/decision`, { method: 'POST', body: '{}' })).status, 415);
    assert.equal((await fetch(`${inbox.url}/approvals/id/decision`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://foreign.example' }, body: '{}' })).status, 403);
    const cards = await (await fetch(`${inbox.url}/approvals`)).json(); assert.equal(cards[0].evolveWording, 'Ask first'); assert.equal(JSON.stringify(cards).includes('hidden'), false);
    assert.equal((await (await fetch(`${inbox.url}/approvals/id`)).json()).approvalId, 'a');
    const ui = await fetch(`${inbox.url}/approvals/ui`); const cookie = ui.headers.get('set-cookie').split(';')[0]; const csrf = cookie.split('=')[1]; const page = await ui.text(); assert.match(page, /&lt;script&gt;/); assert.doesNotMatch(page, /<img src=x>/); assert.match(page, /Always do/); assert.match(page, /Act with approval/);
    const response = await fetch(`${inbox.url}/approvals/id/decision`, { method: 'POST', headers: { 'content-type': 'application/json', origin: inbox.url, cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ decision: 'deny' }) }); assert.equal(response.status, 200); assert.equal(forwarded.decision, 'deny'); assert.equal((await store.get('id')).status, 'denied');
  } finally { await inbox.close(); await gateway.close(); }
});

test('checkpoint lookup prefers active records and expiration purges sensitive data', async () => {
  const store = new InMemoryCheckpointStore();
  const base = { approvalId: '42', status: 'pending', toolArgs: { secret: 'value' }, resumePayload: { secret: 'value' }, expiresAt: null };
  await store.save({ ...base, checkpointId: 'old' });
  await store.markClosed('old', 'denied', {});
  await store.save({ ...base, checkpointId: 'active' });
  assert.equal((await store.findByApprovalId(42)).checkpointId, 'active');
  await store.save({ ...base, checkpointId: 'expired', expiresAt: '2000-01-01T00:00:00Z' });
  assert.equal((await store.listPending()).some(item => item.checkpointId === 'expired'), false);
  const expired = await store.get('expired');
  assert.equal(expired.status, 'expired');
  assert.equal('toolArgs' in expired, false);
  assert.equal('resumePayload' in expired, false);
});

test('concurrent resume claims execute at most once and pre-handler outage can retry', async () => {
  let calls = 0, fail = false, executed = 0;
  const server = await serve(async (req, res) => {
    const body = await jsonBody(req);
    if (req.url === '/v1/chat/completions') return json(res, { governance: refs, choices: [{ message: ++calls === 1 ? { role: 'assistant', tool_calls: [{ id: 'call', function: { name: 'tool', arguments: '{"x":1}' } }] } : { role: 'assistant', content: 'done' } }] });
    if (req.url.endsWith('/verify')) return json(res, { approved: true, approvalId: 'a', decisionId: 'd', evidenceId: 'e', runId: body.runId, agentId: body.agentId, toolName: body.toolName, argumentsHash: body.argumentsHash });
    if (!body.approval) return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'a' });
    if (fail) return json(res, {}, 503);
    return json(res, { ...refs, outcome: 'ALLOW', approval: { approved: true, approver: 'person', decisionId: 'd', evidenceId: 'e', runId: body.runId, agentId: body.agentId, toolName: body.toolName, argumentsHash: body.argumentsHash } });
  });
  try {
    const store = new InMemoryCheckpointStore();
    const app = runtime(server.url, store, async () => { executed++; await new Promise(resolve => setTimeout(resolve, 20)); });
    const id = (await app.run({ model: 'm', messages: [], runId: 'run' })).checkpoint.checkpointId;
    fail = true;
    await assert.rejects(app.resumeFromCheckpoint(id, 'proof'));
    assert.equal((await store.get(id)).status, 'pending');
    fail = false;
    const results = await Promise.allSettled([app.resumeFromCheckpoint(id, 'proof'), app.resumeFromCheckpoint(id, 'proof')]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(executed, 1);
    assert.equal((await store.get(id)).status, 'resumed');
  } finally { await server.close(); }
});

test('approval response is allowlisted and a later denial conflicts', async () => {
  const store = new InMemoryCheckpointStore();
  await store.save({ checkpointId: 'id', approvalId: '1', decisionId: 'd', evidenceId: 'e', agentId: 'a', runId: 'r', toolName: 'tool', argumentsHash: 'hash', status: 'pending', expiresAt: null, resumePayload: { state: { context: { workloadToken: 'agent' } }, pending: { argumentsHash: 'hash' } } });
  let credential, context, resumed;
  const adapter = { async decide(request, ctx, human) { credential = human; context = ctx; return { ...request, accepted: true, proof: 'private-proof' }; } };
  const options = { checkpointStore: store, approvalAdapter: adapter, authenticate: () => ({ name: 'Person', credential: 'human' }), resume: async (id, proof) => { resumed = [id, proof.proof]; } };
  const server = await serve(createApprovalInboxHandler(options)); options.origin = server.url;
  try {
    const ui = await fetch(`${server.url}/approvals/ui`); const cookie = ui.headers.get('set-cookie').split(';')[0]; const token = cookie.split('=')[1];
    const send = decision => fetch(`${server.url}/approvals/id/decision`, { method: 'POST', headers: { 'content-type': 'application/json', origin: server.url, cookie, 'x-csrf-token': token }, body: JSON.stringify({ decision }) });
    const result = await send('approve'); assert.equal(result.status, 200); assert.deepEqual(await result.json(), { accepted: true, decision: 'approve', checkpointId: 'id', runOutcome: 'resumed' });
    assert.equal(credential, 'human'); assert.equal(context.workloadToken, 'agent'); assert.deepEqual(resumed, ['id', 'private-proof']); assert.equal((await send('deny')).status, 409);
  } finally { await server.close(); }
});

test('Python bridge subprocess validates approval bindings and failures', async () => {
  const { writeFile } = await import('node:fs/promises');
  const { PythonApprovalAdapter } = await import('../src/index.js');
  const dir = await mkdtemp(join(tmpdir(), 'kontexa-bridge-'));
  await writeFile(join(dir, 'mockbridge.py'), `import json, sys\np = json.load(sys.stdin)\nr = p['request'].copy()\nif p['context'].get('fail'): sys.exit(1)\nif p['context'].get('mismatch'): r['evidenceId'] = 'wrong'\nif p['action'] == 'verify': r['approved'] = True\nelse:\n r['accepted'] = True\n assert p['humanCredential'] == 'human'\njson.dump(r, sys.stdout)\n`);
  const adapter = new PythonApprovalAdapter({ module: 'mockbridge', env: { ...process.env, PYTHONPATH: dir } });
  const req = { approvalId: '42', decisionId: 'd', evidenceId: 'e', runId: 'r', agentId: 'a', toolName: 'tool', argumentsHash: 'hash', decision: 'approve' };
  try {
    assert.equal((await adapter.verify(req, {})).approved, true);
    assert.equal((await adapter.decide(req, {}, 'human')).accepted, true);
    await assert.rejects(adapter.verify(req, { mismatch: true }));
    await assert.rejects(adapter.decide(req, { mismatch: true }, 'human'));
    await assert.rejects(adapter.verify(req, { fail: true }));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('inbox rejects unauthenticated and unsafe requests', async () => {
  const store = new InMemoryCheckpointStore();
  await store.save({ checkpointId: 'id', approvalId: '42', decisionId: 'd', evidenceId: 'e', agentId: 'a', runId: 'r', toolName: 'tool', argumentsHash: 'hash', status: 'pending', expiresAt: null, resumePayload: { state: { context: {} }, pending: { argumentsHash: 'hash' } } });
  let approver;
  const options = { checkpointStore: store, approvalAdapter: { async decide(request) { approver = request.approver; return { ...request, accepted: true }; } }, authenticate: req => req.headers.authorization ? { name: 'real' } : null };
  const server = await serve(createApprovalInboxHandler(options)); options.origin = server.url;
  try {
    assert.equal((await fetch(`${server.url}/approvals`)).status, 401);
    const auth = { authorization: 'yes' };
    const ui = await fetch(`${server.url}/approvals/ui`, { headers: auth });
    assert.equal(ui.headers.get('x-frame-options'), 'DENY');
    const page = await ui.text(); assert.match(page, /Always do, Ask first, Never do/); assert.doesNotMatch(page, /Boundaries:.*Escalate/);
    const cookie = ui.headers.get('set-cookie').split(';')[0], token = cookie.split('=')[1];
    const headers = { ...auth, 'content-type': 'application/json', origin: server.url, cookie, 'x-csrf-token': token };
    const send = (h, body = '{}') => fetch(`${server.url}/approvals/id/decision`, { method: 'POST', headers: h, body });
    assert.equal((await send({ ...headers, 'content-type': 'text/plain' })).status, 415);
    assert.equal((await send({ ...headers, origin: 'http://foreign.example' })).status, 403);
    assert.equal((await send({ ...headers, 'x-csrf-token': 'invalid' })).status, 403);
    assert.equal((await send({ ...headers, 'x-csrf-token': '' })).status, 403);
    assert.equal((await send(headers, 'x'.repeat(65537))).status, 413);
    assert.equal((await send(headers, JSON.stringify({ decision: 'deny', approver: 'forged' }))).status, 200);
    assert.equal(approver, 'real');
  } finally { await server.close(); }
});

test('stale file lock is recovered', async () => {
  const { mkdir, writeFile, utimes } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'kontexa-lock-')); const path = join(dir, 'store.json');
  try {
    await mkdir(`${path}.lock`); await writeFile(`${path}.lock/owner.json`, JSON.stringify({ pid: 99999999 }));
    await utimes(`${path}.lock`, new Date(0), new Date(0));
    const store = new FileCheckpointStore(path, { staleLockMs: 1 });
    await store.save({ checkpointId: 'id', status: 'pending' }); assert.equal((await store.get('id')).checkpointId, 'id');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('terminal verification closes checkpoints while outages and mismatches remain retryable', async () => {
  let mode = 'denied';
  const server = await serve(async (req, res) => { const body = await jsonBody(req); if (req.url === '/v1/chat/completions') return json(res, { governance: refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'call', function: { name: 'tool', arguments: '{"x":1}' } }] } }] }); if (req.url.endsWith('/verify')) { if (mode === 'outage') return json(res, {}, 503); return json(res, { ...body, approvalId: '42', approved: mode === 'mismatch', evidenceId: mode === 'mismatch' ? 'wrong' : 'e', status: mode }); } return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 42 }); });
  try {
    for (const status of ['denied', 'expired', 'cancelled', 'outage', 'mismatch']) {
      mode = status; const store = new InMemoryCheckpointStore(); const app = runtime(server.url, store);
      const suspended = await app.run({ model: 'm', messages: [], runId: 'run' }); const id = suspended.checkpoint.checkpointId;
      assert.equal((await store.get(id)).approvalId, '42'); assert.equal((await store.findByApprovalId(42)).checkpointId, id);
      const released = []; app.dispatcher.releaseRun = runId => released.push(runId);
      await assert.rejects(app.resumeFromCheckpoint(id, 'proof'));
      assert.deepEqual(released, ['outage', 'mismatch'].includes(status) ? [] : ['run']);
      const record = await store.get(id); assert.equal(record.status, ['outage', 'mismatch'].includes(status) ? 'pending' : status);
      if (record.status !== 'pending') { assert.equal('toolArgs' in record, false); assert.equal('resumePayload' in record, false); }
    }
  } finally { await server.close(); }
});

test('resume forwards workload identity and supports a second suspension', async () => {
  let completions = 0; const seen = [];
  const server = await serve(async (req, res) => {
    const body = await jsonBody(req); seen.push([req.url, req.headers['x-kognita-workload-token'] ?? req.headers.authorization?.replace(/^Bearer /, '')]);
    if (req.url === '/v1/chat/completions') return json(res, { governance: refs, choices: [{ message: ++completions === 1 ? { role: 'assistant', tool_calls: [{ id: 'one', function: { name: 'tool', arguments: '{"x":1}' } }, { id: 'two', function: { name: 'tool', arguments: '{"x":2}' } }] } : { role: 'assistant', content: 'done' } }] });
    if (req.url.endsWith('/verify')) return json(res, { ...body, approvalId: 42, approved: true });
    if (!body.approval) return json(res, { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 42 });
    return json(res, { ...refs, outcome: 'ALLOW', approval: { approved: true, approver: 'person', decisionId: 'd', evidenceId: 'e', runId: body.runId, agentId: body.agentId, toolName: body.toolName, argumentsHash: body.argumentsHash } });
  });
  try {
    const store = new InMemoryCheckpointStore(); const app = runtime(server.url, store);
    const first = await app.run({ model: 'm', messages: [], runId: 'run' });
    const second = await app.resumeFromCheckpoint(first.checkpoint.checkpointId, 'proof', { workloadToken: 'temporary' });
    assert.equal(second.status, 'suspended'); assert.notEqual(second.checkpoint.checkpointId, first.checkpoint.checkpointId);
    assert.equal((await app.resumeFromCheckpoint(second.checkpoint.checkpointId, 'proof', { workloadToken: 'temporary' })).status, 'finished');
    assert.ok(seen.filter(([path]) => path.endsWith('/verify')).every(([, auth]) => auth === 'temporary'));
    assert.ok(seen.filter(([path], i) => i > 1 && (path === '/v1/decide' || path === '/v1/chat/completions')).every(([, auth]) => auth === 'temporary'));
  } finally { await server.close(); }
});

test('concurrent stale-lock recovery preserves both checkpoint updates', async t => {
  const { mkdtemp, mkdir, writeFile, utimes, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'kontexa-lock-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'checkpoints.json'); const lock = `${path}.lock`; await mkdir(lock); await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: 2147483647, nonce: 'old' })); await utimes(lock, new Date(0), new Date(0));
  const first = new FileCheckpointStore(path, { staleLockMs: 1 }); const second = new FileCheckpointStore(path, { staleLockMs: 1 });
  await Promise.all([first.save({ checkpointId: 'one', status: 'pending' }), second.save({ checkpointId: 'two', status: 'pending' })]);
  assert.equal((await first.listPending()).length, 2);
});
