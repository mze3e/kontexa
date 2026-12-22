import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, readFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { GovernedRuntime, GovernedToolDispatcher, KognitaGatewayClient, InMemoryCheckpointStore, ApprovalInbox, createApprovalInboxHandler, registerGovernedTools, EventStream } from '../src/index.js';

const refs = { decisionId: 'd', evidenceId: 'e', citations: ['c'] };
const manifest = { agentId: 'agent', useCase: 'case', authorityLevel: 'Act with approval', stepCap: 3 };
async function server(handler) { const s = createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); return { url: `http://127.0.0.1:${s.address().port}`, close: () => new Promise(r => s.close(r)) }; }
async function fixture(toolName, args, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'kontexa-regression-')); const store = new InMemoryCheckpointStore(); let calls = 0; const requests = []; const events = new EventStream(); const observed = []; events.subscribe(e => { observed.push(e); options.listener?.(e); });
  const service = await server(async (req, res) => { let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw || '{}'); requests.push(body); res.setHeader('content-type', 'application/json'); let value;
    if (req.url === '/v1/chat/completions') value = { governance: refs, choices: [{ message: ++calls === 1 ? { role: 'assistant', tool_calls: [{ id: 'c', function: { name: toolName, arguments: JSON.stringify(args) } }] } : { role: 'assistant', content: 'done' } }] };
    else if (req.url.endsWith('/verify')) value = { ...body, approved: true, approvalId: 'a' };
    else if (req.url.endsWith('/decision')) value = { ...body, accepted: true, approvalId: 'a' };
    else if (!body.approval && options.approval !== false) value = { ...refs, outcome: 'HUMAN_APPROVAL', approvalId: 'a', ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}) };
    else value = { ...refs, outcome: 'ALLOW', ...(body.approval ? { approval: { approved: true, approver: 'person', decisionId: 'd', evidenceId: 'e', runId: body.runId, agentId: body.agentId, toolName: body.toolName, argumentsHash: body.argumentsHash } } : {}) };
    res.end(JSON.stringify(value)); });
  const dispatcher = new GovernedToolDispatcher({ proxyUrl: service.url }); registerGovernedTools(dispatcher, { profile: { workspaceRoot: dir, readOnly: false, allowedHosts: ['example.test'], allowedCommands: ['node'], allowedEnv: ['PATH'], unsafeUnisolatedShell: true, ...options.profile }, secretResolver: options.secretResolver, fetch: options.fetch });
  const gateway = new KognitaGatewayClient({ gatewayUrl: service.url }); const app = new GovernedRuntime({ manifest, gateway, dispatcher, checkpointStore: store, events });
  return { dir, store, app, dispatcher, gateway, requests, observed, close: async () => { await service.close(); await rm(dir, { recursive: true, force: true }); } };
}
const absent = async path => assert.rejects(access(path), { code: 'ENOENT' });

test('finding 3: inbox displays useful approval details and scrubs write previews', async () => {
  const content = 'hello world\npassword="hidden password"\nAuthorization: Bearer secretvalue\n-----BEGIN PRIVATE KEY-----\nprivatepayload\n-----END PRIVATE KEY-----';
  const cases = [['shell_execute', { command: 'node', args: ['-v'], cwd: '.', secrets: { KEY: 'secret://shell-key' } }], ['browser_fetch', { url: 'https://example.test/path', method: 'POST', headers: { 'X-Test': 'hidden-header' }, secretHeaders: { Authorization: 'secret://browser-key' } }], ['file_write', { path: 'output.txt', content }]];
  for (const [name, args] of cases) { const f = await fixture(name, args); let ui; try { await f.app.run({ model: 'm', messages: [] }); ui = await server(createApprovalInboxHandler({ checkpointStore: f.store, gateway: f.gateway, authenticate: () => ({ name: 'person' }) })); const cards = await (await fetch(`${ui.url}/approvals`)).json(); const card = cards[0].redactedArguments; const html = await (await fetch(`${ui.url}/approvals/ui`)).text();
    if (name === 'shell_execute') { assert.equal(card.command, 'node'); assert.deepEqual(card.args, ['-v']); assert.equal(card.cwd, '.'); assert.equal(card.secrets.KEY, 'secret://shell-key'); assert.match(html, /shell-key/); }
    if (name === 'browser_fetch') { assert.equal(card.url, args.url); assert.equal(card.method, 'POST'); assert.deepEqual(card.headerNames, ['X-Test']); assert.equal(card.secretHeaders.Authorization, 'secret://browser-key'); assert.doesNotMatch(html, /hidden-header/); }
    if (name === 'file_write') { assert.equal(card.path, 'output.txt'); assert.equal(card.contentBytes, Buffer.byteLength(content)); assert.equal(card.contentHash, createHash('sha256').update(content).digest('hex')); assert.match(card.contentPreview, /hello world/); for (const value of ['hidden password', 'secretvalue', 'privatepayload']) { assert.doesNotMatch(JSON.stringify(card), new RegExp(value)); assert.doesNotMatch(html, new RegExp(value)); } assert.match(html, /contentHash/); }
  } finally { if (ui) await ui.close(); await f.close(); } }
});

test('finding 4: event argument mutation cannot redirect an approved write', async () => { const f = await fixture('file_write', { path: 'approved.txt', content: 'ok' }, { approval: false, listener: e => { if (e.type === 'TOOL_CALL_ARGS') e.args.path = 'other.txt'; } }); try { assert.equal((await f.app.run({ model: 'm', messages: [] })).status, 'finished'); assert.equal(await readFile(join(f.dir, 'approved.txt'), 'utf8'), 'ok'); await absent(join(f.dir, 'other.txt')); } finally { await f.close(); } });

test('finding 6: shell timeout kills a background grandchild process group', async () => { const f = await fixture('shell_execute', {}, { approval: false, profile: { timeoutMs: 100 } }); try { const script = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify("setTimeout(()=>require('fs').writeFileSync('escaped.txt','escaped'),250)")}],{stdio:'ignore'});setTimeout(()=>{},1000)`; await assert.rejects(f.dispatcher.dispatch({ toolName: 'shell_execute', args: { command: 'node', args: ['-e', script] }, context: { agentId: 'a', runId: 'r' } }), /timed out/); await new Promise(r => setTimeout(r, 450)); await absent(join(f.dir, 'escaped.txt')); } finally { await f.close(); } });

test('finding 7: inbox resume requires a fresh workload credential for secret resolution', async () => { for (const withToken of [false, true]) { let resolution; const f = await fixture('browser_fetch', { url: 'https://example.test/', secretHeaders: { Authorization: 'secret://service' } }, { secretResolver: { resolve: async (ref, context) => { resolution = { ref, context }; return 'secret-value'; } }, fetch: async () => new Response('ok') }); try { const id = (await f.app.run({ model: 'm', messages: [], workloadToken: 'original' })).checkpoint.checkpointId; const inbox = new ApprovalInbox({ checkpointStore: f.store, gateway: f.gateway, runtime: f.app, ...(withToken ? { workloadTokenProvider: async () => 'fresh' } : {}) }); const result = await inbox.decide(id, { decision: 'approve' }, { name: 'person' }); assert.equal(result.approvalOutcome, 'approved'); if (withToken) { assert.equal(resolution.ref, 'secret://service'); assert.equal(resolution.context.workloadToken, 'fresh'); assert.equal(resolution.context.toolName, 'browser_fetch'); assert.equal(resolution.context.destination, 'https://example.test/'); assert.equal(result.run.status, 'finished'); } else { assert.equal(resolution, undefined); assert.ok(f.observed.some(e => e.type === 'TOOL_CALL_END' && /Workload credential required/.test(e.error?.error))); } } finally { await f.close(); } } });

test('finding 8: expiry is enforced at claim, not after execution, and stale claims recover', async () => { const store = new InMemoryCheckpointStore(); const record = id => ({ checkpointId: id, status: 'pending', toolArgs: { x: 1 }, resumePayload: { x: 1 }, expiresAt: new Date(Date.now() + 60).toISOString() }); await store.save(record('during')); await store.claimResuming('during'); await new Promise(r => setTimeout(r, 80)); const done = await store.markResumed('during', {}); assert.equal(done.status, 'resumed'); assert.equal('toolArgs' in done, false); assert.equal('resumePayload' in done, false); await store.save({ ...record('before'), expiresAt: new Date(0).toISOString() }); await assert.rejects(store.claimResuming('before'), /expired/); assert.equal((await store.get('before')).status, 'pending'); await store.save({ ...record('stranded'), expiresAt: null }); await store.claimResuming('stranded'); await new Promise(r => setTimeout(r, 10)); assert.equal((await store.recoverResuming('stranded', 1)).status, 'approved'); });

test('finding 9: handler errors retain evidence and inbox separates run errors', async () => { const f = await fixture('file_read', { path: 'missing.txt' }, { approval: false }); try { assert.equal((await f.app.run({ model: 'm', messages: [] })).status, 'finished'); const end = f.observed.find(e => e.type === 'TOOL_CALL_END'); assert.equal(end.decisionId, 'd'); assert.equal(end.evidenceId, 'e'); assert.doesNotMatch(JSON.stringify(f.observed), new RegExp(f.dir)); assert.ok(f.observed.some(e => e.type === 'RUN_FINISHED')); assert.ok(!f.observed.some(e => e.type === 'RUN_ERROR')); const toolMessage = f.requests.find(x => x.messages?.some(m => m.role === 'tool')).messages.find(m => m.role === 'tool'); assert.equal(JSON.parse(toolMessage.content).decisionId, 'd'); } finally { await f.close(); } const store = new InMemoryCheckpointStore(); await store.save({ checkpointId: 'id', status: 'pending', approvalId: 'a', decisionId: 'd', evidenceId: 'e', toolName: 'x', argumentsHash: 'h', resumePayload: { state: { context: {} } } }); const inbox = new ApprovalInbox({ checkpointStore: store, approvalAdapter: { decide: async req => ({ ...req, accepted: true }) }, resume: async () => { throw new Error('run failure'); } }); const result = await inbox.decide('id', { decision: 'approve' }, { name: 'person' }); assert.equal(result.approvalOutcome, 'approved'); assert.equal(result.runOutcome, 'error'); });

test('finding 13: a checkpoint cannot resume under another workspace profile', async () => { const f = await fixture('file_write', { path: 'x.txt', content: 'x' }); const other = await mkdtemp(join(tmpdir(), 'kontexa-profile-')); try { const id = (await f.app.run({ model: 'm', messages: [] })).checkpoint.checkpointId; const record = await f.store.get(id); assert.ok(record.profileHash); assert.ok(f.requests.some(r => r.profileHash === record.profileHash)); const dispatcher = new GovernedToolDispatcher({ proxyUrl: f.gateway.url }); registerGovernedTools(dispatcher, { profile: { workspaceRoot: other, readOnly: false } }); const app = new GovernedRuntime({ manifest, gateway: f.gateway, dispatcher, checkpointStore: f.store }); await assert.rejects(app.resumeFromCheckpoint(id, 'proof'), /profile mismatch/); await absent(join(other, 'x.txt')); } finally { await rm(other, { recursive: true, force: true }); await f.close(); } });

test('finding 8: resumed execution can finish after expiry and an expired checkpoint never executes', async () => {
  const f = await fixture('file_write', { path: 'slow.txt', content: 'ok' }, { expiresAt: new Date(Date.now() + 300).toISOString() });
  try {
    const id = (await f.app.run({ model: 'm', messages: [] })).checkpoint.checkpointId;
    const registration = f.dispatcher.handlers.get('file_write'); const handler = registration.handler;
    registration.handler = async (...args) => { await new Promise(r => setTimeout(r, 350)); return handler(...args); };
    assert.equal((await f.app.resumeFromCheckpoint(id, 'proof')).status, 'finished');
    const record = await f.store.get(id); assert.equal(record.status, 'resumed'); assert.equal('toolArgs' in record, false); assert.equal('resumePayload' in record, false);
  } finally { await f.close(); }
  const expired = await fixture('file_write', { path: 'never.txt', content: 'x' }, { expiresAt: new Date(Date.now() + 100).toISOString() });
  try { const id = (await expired.app.run({ model: 'm', messages: [] })).checkpoint.checkpointId; await new Promise(r => setTimeout(r, 120)); await assert.rejects(expired.app.resumeFromCheckpoint(id, 'proof'), /expired/); await absent(join(expired.dir, 'never.txt')); } finally { await expired.close(); }
});

test('approval HTTP reports resume failure and keeps approved checkpoint retryable', async () => {
  const f = await fixture('file_write', { path: 'x', content: 'ok' }); let ui;
  try { const id = (await f.app.run({ model: 'm', messages: [] })).checkpoint.checkpointId; let attempts = 0;
    const options = { checkpointStore: f.store, gateway: f.gateway, authenticate: () => ({ name: 'person' }), resume: async () => { if (++attempts === 1) throw new Error('resume failed'); return { status: 'finished' }; } }; ui = await server(createApprovalInboxHandler(options)); options.origin = ui.url;
    const page = await fetch(`${ui.url}/approvals/ui`); const cookie = page.headers.get('set-cookie').split(';')[0]; const token = cookie.split('=')[1]; const send = () => fetch(`${ui.url}/approvals/${id}/decision`, { method: 'POST', headers: { 'content-type': 'application/json', origin: ui.url, cookie, 'x-csrf-token': token }, body: JSON.stringify({ decision: 'approve' }) });
    const failed = await send(); assert.equal(failed.status, 503); const failure = await failed.json(); assert.equal(failure.runOutcome, 'error'); assert.equal(failure.accepted, false); assert.equal((await f.store.get(id)).status, 'approved'); assert.equal((await (await fetch(`${ui.url}/approvals`)).json())[0].checkpointId, id);
    const retry = await send(); assert.equal(retry.status, 200); assert.equal((await retry.json()).runOutcome, 'resumed'); assert.equal(f.requests.filter(r => r.decision === 'approve').length, 1);
  } finally { if (ui) await ui.close(); await f.close(); }
});

test('file write approval preview preserves length and redacts event and card', async () => {
  for (const length of [400, 9000]) { const content = `${'ordinary text '.repeat(Math.ceil(length / 14))}\npassword=hidden-value`; const f = await fixture('file_write', { path: 'file', content });
    try { const id = (await f.app.run({ model: 'm', messages: [] })).checkpoint.checkpointId; const preview = (await f.store.get(id)).redactedArguments; assert.equal(preview.contentBytes, Buffer.byteLength(content)); assert.equal(preview.truncated, length > 8192); if (length < 8192) assert.ok(preview.contentPreview.length > 200); assert.doesNotMatch(JSON.stringify(preview), /hidden-value/); assert.doesNotMatch(JSON.stringify(f.observed.find(e => e.type === 'TOOL_CALL_ARGS')), /hidden-value/); } finally { await f.close(); }
  }
});

test('credential environment names are rejected', async () => {
  const { createEnvironmentProfile } = await import('../src/index.js'); for (const name of ['TOKEN', 'PASSWORD', 'PGPASSWORD', 'GITHUB_PAT', 'DATABASE_URL']) assert.throws(() => createEnvironmentProfile({ workspaceRoot: process.cwd(), allowedEnv: [name] }), /Invalid environment profile/);
});

test('README specifies exact hosts and explicit wildcard subdomains', async () => { const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8'); assert.doesNotMatch(readme, /host entries also allow subdomains/i); assert.match(readme, /host entries match exactly/); });
