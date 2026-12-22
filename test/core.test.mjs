import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { KognitaGatewayClient, GovernedToolDispatcher, GovernedRuntime, EventStream, strongestOutcome, outcomeToBoundary, authorityToAutonomy, argumentsHash } from '../src/index.js';
const refs = { decisionId: 'd1', evidenceId: 'e1', citations: ['rule-1'] };
async function server(handler) { const s = http.createServer(handler); await new Promise(r => s.listen(0, '127.0.0.1', r)); return { url: `http://127.0.0.1:${s.address().port}`, close: () => new Promise(r => s.close(r)) }; }
async function body(req) { let b = ''; for await (const c of req) b += c; return JSON.parse(b); }
function json(res, data, status = 200) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); }
const context = { runId: 'run', agentId: 'agent', sessionId: 'session', useCase: 'case', workloadToken: 'workload' };
test('gateway routes and fails closed', async () => {
  let mode = 'ok'; const s = await server(async (req, res) => { assert.equal(req.url, '/v1/chat/completions'); assert.equal(req.headers['x-kognita-run-id'], 'run'); assert.equal(req.headers['x-kognita-workload-token'], 'workload'); await body(req); if (mode === 'error') { res.writeHead(500); return res.end('bad'); } json(res, mode === 'missing' ? { choices: [{ message: {} }] } : { governance: refs, choices: [{ message: { role: 'assistant', content: 'ok' } }] }); });
  try { const g = new KognitaGatewayClient({ gatewayUrl: s.url }); assert.equal((await g.complete({ model: 'm', messages: [] }, context)).choices[0].message.content, 'ok'); for (mode of ['error', 'missing']) await assert.rejects(g.complete({ model: 'm', messages: [] }, context)); assert.throws(() => new KognitaGatewayClient({})); assert.throws(() => new KognitaGatewayClient({ gatewayUrl: s.url, openaiApiKey: 'x' })); } finally { await s.close(); }
  await assert.rejects(new KognitaGatewayClient({ gatewayUrl: s.url, timeoutMs: 100 }).complete({ model: 'm', messages: [] }));
});
test('dispatcher enforces outcomes and precedence', async () => {
  let outcome = 'DENY', count = 0; const s = await server(async (req, res) => { assert.equal(req.url, '/v1/decide'); await body(req); json(res, { ...refs, outcome }); });
  try { const d = new GovernedToolDispatcher({ proxyUrl: s.url }); d.register('t', () => ++count); for (outcome of ['DENY', 'ESCALATE', 'UNKNOWN']) await assert.rejects(d.dispatch({ toolName: 't', args: {}, context })); outcome = 'HUMAN_APPROVAL'; const suspended = await d.dispatch({ toolName: 't', args: {}, context }); assert.equal(suspended.status, 'suspended'); assert.equal(suspended.checkpoint.argumentsHash, argumentsHash({})); assert.equal(count, 0); outcome = 'ALLOW'; assert.equal((await d.dispatch({ toolName: 't', args: {}, context })).result, 1); assert.equal(strongestOutcome(['ALLOW', 'HUMAN_APPROVAL', 'DENY']), 'DENY'); assert.equal(outcomeToBoundary('ALLOW'), 'Always do'); assert.equal(authorityToAutonomy('Draft'), 'L3 Draft'); } finally { await s.close(); }
  await assert.rejects(new GovernedToolDispatcher({ proxyUrl: s.url, timeoutMs: 100 }).dispatch({ toolName: 't', args: {}, context }));
});
test('runtime suspends, verifies approval, resumes and emits references', async () => {
  let calls = 0, executed = 0; const events = new EventStream(), seen = []; events.subscribe(e => seen.push(e));
  const s = await server(async (req, res) => { const data = await body(req); if (req.url.includes('completions')) { calls++; return json(res, { governance: refs, choices: [{ message: calls === 1 ? { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 't', arguments: '{"x":1}' } }] } : { role: 'assistant', content: 'done' } }] }); } if (!data.approval) return json(res, { ...refs, outcome: 'HUMAN_APPROVAL' }); return json(res, { ...refs, outcome: 'ALLOW', approval: { approved: data.approval.proof === 'valid', approver: 'Pat', decisionId: 'd1', evidenceId: 'e1', runId: data.runId, agentId: data.agentId, toolName: data.toolName, argumentsHash: data.argumentsHash } }); });
  try { const dispatcher = new GovernedToolDispatcher({ proxyUrl: s.url }); dispatcher.register('t', () => ++executed); const runtime = new GovernedRuntime({ manifest: { agentId: 'agent', useCase: 'case', authorityLevel: 'Draft', stepCap: 3 }, gateway: new KognitaGatewayClient({ gatewayUrl: s.url }), dispatcher, events }); const first = await runtime.run({ model: 'm', messages: [], runId: 'run' }); assert.equal(first.status, 'suspended'); assert.equal(executed, 0); await assert.rejects(runtime.resume(first.checkpoint, { decisionId: 'forged', evidenceId: 'e1' })); await assert.rejects(runtime.resume(first.checkpoint, { decisionId: 'd1', evidenceId: 'e1', proof: 'bad' })); assert.equal(executed, 0); const done = await runtime.resume(first.checkpoint, { decisionId: 'd1', evidenceId: 'e1', proof: 'valid' }); assert.equal(done.status, 'finished'); assert.equal(executed, 1); assert.ok(seen.some(e => e.type === 'TOOL_CALL_END' && e.evidenceId === 'e1' && e.citations[0] === 'rule-1')); assert.ok(seen.some(e => e.type === 'RUN_SUSPENDED')); } finally { await s.close(); }
});
test('runtime enforces step cap and rejects credentials', async () => {
  const s = await server(async (req, res) => { await body(req); json(res, req.url.includes('completions') ? { governance: refs, choices: [{ message: { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 't', arguments: '{}' } }] } }] } : { ...refs, outcome: 'ALLOW' }); });
  try { const d = new GovernedToolDispatcher({ proxyUrl: s.url }); d.register('t', () => 'ok'); const base = { manifest: { agentId: 'a', useCase: 'u', authorityLevel: 'Suggest', stepCap: 1 }, gateway: new KognitaGatewayClient({ gatewayUrl: s.url }), dispatcher: d }; assert.throws(() => new GovernedRuntime({ ...base, manifest: { ...base.manifest, apiKey: 'x' } })); await assert.rejects(new GovernedRuntime(base).run({ model: 'm', messages: [] }), /step cap/); } finally { await s.close(); }
});
test('doctor reports gateway reachability', async () => {
  const s = await server((req, res) => json(res, { ok: true }));
  const cli = (...args) => new Promise(resolve => { const child = spawn(process.execPath, ['bin/kontexa.js', 'doctor', ...args], { env: { ...process.env, KOGNITA_GATEWAY_URL: '' } }); let output = ''; child.stdout.on('data', d => output += d); child.stderr.on('data', d => output += d); child.on('close', code => resolve({ code, output })); });
  try { assert.equal((await cli('--gateway', s.url)).code, 0); assert.equal((await cli()).code, 1); } finally { await s.close(); } assert.equal((await cli('--gateway', s.url)).code, 1);
});

test('argument hashes are canonical for equivalent JSON objects', () => {
  assert.equal(argumentsHash({ b: 2, a: { y: 1, x: 2 } }), argumentsHash({ a: { x: 2, y: 1 }, b: 2 }));
  assert.notEqual(argumentsHash({ a: 1 }), argumentsHash({ a: 2 }));
  assert.throws(() => argumentsHash({ value: undefined }));
});

test('gateway timeout includes a stalled response body', async () => {
  const s = await server((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{'); });
  try { await assert.rejects(new KognitaGatewayClient({ gatewayUrl: s.url, timeoutMs: 50 }).complete({ model: 'm', messages: [] })); }
  finally { await s.close(); }
});
