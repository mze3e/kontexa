import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { GovernedRuntime, GovernedToolDispatcher, InMemoryCheckpointStore, KognitaGatewayClient, KognitaMcpDispatcher } from '../src/index.js';

const url = 'http://127.0.0.1:9';
const loopback = { lo: [{ address: '127.0.0.1', internal: true }] };
const real = { readdirSync: fs.readdirSync, networkInterfaces: os.networkInterfaces };
const secrets = /^(?:KOGNITA_MCP_.+|.*_API_KEY|AWS_.*)$/;

// Present a different host network to the checks without needing root.
function network(names, interfaces) {
  fs.readdirSync = (path, ...rest) => path === '/sys/class/net' ? names : real.readdirSync(path, ...rest);
  os.networkInterfaces = () => interfaces;
  syncBuiltinESMExports();
}
function clean(t) {
  const before = { ...process.env };
  for (const name of Object.keys(process.env)) if (secrets.test(name)) delete process.env[name];
  t.after(() => {
    for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
    Object.assign(process.env, before);
    Object.assign(fs, { readdirSync: real.readdirSync });
    Object.assign(os, { networkInterfaces: real.networkInterfaces });
    syncBuiltinESMExports();
  });
}
function build(mcp, gatewayUrl = url) {
  const calls = [];
  const fetch = async target => { calls.push(String(target)); throw new Error('offline'); };
  const gateway = new KognitaGatewayClient({ gatewayUrl, delegationId: 'd', fetch });
  const dispatcher = mcp ? new KognitaMcpDispatcher({ proxyUrl: url + '/mcp', delegationId: 'd', tools: ['read_note'], fetch })
    : new GovernedToolDispatcher({ proxyUrl: url, fetch });
  const make = () => new GovernedRuntime({ gateway, dispatcher, checkpointStore: new InMemoryCheckpointStore(),
    manifest: { agentId: 'a', useCase: 'p', authorityLevel: 'Act with approval', stepCap: 1 } });
  return { calls, make };
}
const input = { model: 'm', messages: [{ role: 'user', content: 'hi' }], principalId: 'alice', purpose: 'p', workloadToken: 'w' };

test('a provider credential stops start, run and resume', async t => {
  clean(t);
  const { calls, make } = build(false);
  for (const name of ['OPENAI_API_KEY', 'KOGNITA_MCP_NOTES']) {
    const runtime = make();
    process.env[name] = 'secret-value';
    const refused = error => /credentials from the agent process/.test(error.message) && !error.message.includes('secret-value');
    assert.throws(make, refused);
    await assert.rejects(runtime.run(input), refused);
    await assert.rejects(runtime.resumeFromCheckpoint('c', null, { workloadToken: 'w' }), refused);
    delete process.env[name];
    make();
  }
  assert.deepEqual(calls, []);
});

test('a network route stops start, run and resume', { skip: process.platform !== 'linux' }, async t => {
  clean(t);
  const { calls, make } = build(true);
  network(['lo'], loopback);
  const runtime = make();
  for (const [names, interfaces] of [
    [['lo', 'eth0'], loopback], [['eth0'], loopback], [[], loopback], [['lo'], {}],
    [['lo'], { lo: [...loopback.lo, { address: '10.0.0.2', internal: false }] }],
    [['lo'], { lo: [{ address: '127.0.0.1', internal: false }] }],
    [['lo'], { lo: [{ address: '10.0.0.2', internal: true }] }]
  ]) {
    network(names, interfaces);
    const refused = /loopback-only network namespace/;
    assert.throws(make, refused);
    await assert.rejects(runtime.run(input), refused);
    await assert.rejects(runtime.resumeFromCheckpoint('c', null, { workloadToken: 'w' }), refused);
  }
  assert.deepEqual(calls, []);
  network(['lo'], loopback);
  make();
});

test('the doctor command applies both checks before contacting Kognita', async t => {
  clean(t);
  const bin = fileURLToPath(new URL('../bin/kontexa.js', import.meta.url));
  const doctor = (env, ...args) => spawnSync(process.execPath, [bin, 'doctor', ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH, ...env }, timeout: 20000 });
  const keyed = doctor({ OPENAI_API_KEY: 'secret-value' }, '--gateway', url);
  assert.equal(keyed.status, 1);
  assert.match(keyed.stderr, /credentials from the agent process/);
  assert(!(keyed.stdout + keyed.stderr).includes('secret-value'));
  const remote = doctor({}, '--isolated', '--gateway', 'https://example.com');
  assert.equal(remote.status, 1);
  assert.match(remote.stderr, /loopback relay is required/);
  assert.match(doctor({}, '--gateway', url).stderr, /unconfigured or unreachable/);
});
