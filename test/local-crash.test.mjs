import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as k from '../src/index.js';

// Real processes: each worker approves the same payment, and the first is killed inside the tool.
const self = fileURLToPath(import.meta.url);
if (process.env.CRASH_WORKER) await worker(JSON.parse(process.env.CRASH_WORKER));
else {
  for (const kill of ['before', 'after']) test(`alone, a payment whose process is killed ${kill} it returns is not made twice after a restart`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'kontexa-crash-')); t.after(() => rm(dir, { recursive: true, force: true }));
    const server = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk; const answered = JSON.parse(raw).messages.some(m => m.role === 'tool');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: answered ? { role: 'assistant', content: 'done' } : { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'pay', arguments: '{"to":"a"}' } }] } }] }));
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
    const base = { dir, url: `http://127.0.0.1:${server.address().port}/v1` };
    const started = await start({ ...base, step: 'run' }); assert.equal(started.code, 0, started.err);
    const { id } = JSON.parse(started.out);
    const crashed = await start({ ...base, step: 'approve', id, kill }); assert.equal(crashed.signal, 'SIGKILL', crashed.err);
    const paid = kill === 'after' ? 'paid\n' : '';
    const read = async () => readFile(join(dir, 'ledger'), 'utf8').catch(() => '');
    assert.equal(await read(), paid);
    const again = await start({ ...base, step: 'recover', id }); assert.equal(again.code, 0, again.err);
    assert.equal(JSON.parse(again.out).refused, true, again.out);
    assert.equal(await read(), paid);
  });
}
async function start(task) {
  const child = spawn(process.execPath, [self], { env: { PATH: process.env.PATH, CRASH_WORKER: JSON.stringify(task) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = ''; child.stdout.on('data', c => { out += c; }); child.stderr.on('data', c => { err += c; });
  const [code, signal] = await once(child, 'close'); return { code, signal, out, err };
}
async function worker({ dir, url, step, id, kill }) {
  const store = new k.FileCheckpointStore(join(dir, 'runs.json')); const approvals = new k.LocalApprovals({ store: new k.FileCheckpointStore(join(dir, 'approvals.json')) });
  const dispatcher = new k.LocalToolDispatcher({ askFirst: ['pay'], approvals });
  dispatcher.register('pay', async () => { if (kill === 'before') process.kill(process.pid, 'SIGKILL'); await appendFile(join(dir, 'ledger'), 'paid\n'); if (kill === 'after') process.kill(process.pid, 'SIGKILL'); });
  const gateway = new k.LocalModelClient({ baseUrl: url });
  const runtime = new k.GovernedRuntime({ manifest: { agentId: 'a', useCase: 'u', authorityLevel: 'Draft', stepCap: 4 }, gateway, dispatcher, checkpointStore: store });
  if (step === 'run') { const { checkpoint } = await runtime.run({ model: 'm', messages: [{ role: 'user', content: 'x' }] }); process.stdout.write(JSON.stringify({ id: checkpoint.checkpointId })); return; }
  const inbox = new k.ApprovalInbox({ checkpointStore: store, gateway, runtime }); const decide = () => inbox.decide(id, { decision: 'approve' }, { name: 'Dana' });
  if (step === 'approve') { await decide(); return; }
  // The documented operator step reopens the run's claim. The used approval must still refuse.
  await new Promise(done => setTimeout(done, 20)); await store.recoverResuming(id, 1); let refused = 0; const why = [];
  for (const attempt of [() => runtime.resumeFromCheckpoint(id, {}), decide]) { try { const r = await attempt(); why.push(r?.status ?? r?.runOutcome); } catch (error) { refused += 1; why.push(error.message); } }
  process.stdout.write(JSON.stringify({ refused: refused === 2, why }));
}
