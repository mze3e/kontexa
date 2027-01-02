import { mkdir, readFile, writeFile, rename, rm, stat, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const copy = value => value == null ? value : structuredClone(value);
function transition(items, id, status, resolution) {
  const item = items[id];
  if (!item || !((status === 'approved' && item.status === 'pending') || (status === 'resuming' && ['pending', 'approved'].includes(item.status)) || (status === 'resumed' && item.status === 'resuming') || (['denied', 'expired', 'cancelled'].includes(status) && ['pending', 'approved'].includes(item.status)))) throw new Error('Checkpoint state conflict');
  // A person's answer to a local approval is final, also when two people answer at the same time.
  if (status === 'denied' && item.kind === 'local-approval' && item.status !== 'pending') throw new Error('Checkpoint state conflict');
  if (status === 'resuming' && item.expiresAt && (!Number.isFinite(Date.parse(item.expiresAt)) || Date.parse(item.expiresAt) <= Date.now())) throw new Error('Checkpoint expired');
  item.status = status; if (status === 'resuming') item.claimedAt = new Date().toISOString(); if (['resumed', 'denied', 'expired', 'cancelled'].includes(status)) { if (item.resumePayload?.spentSteps) item.spentSteps = item.resumePayload.spentSteps; delete item.toolArgs; delete item.resumePayload; delete item.child; delete item.parent; delete item.lineage; } item.updatedAt = new Date().toISOString(); item.resolution = copy(resolution);
  return copy(item);
}
function notifyExpired(records, onExpire) {
  let failure;
  for (const record of records) try { onExpire?.(record); } catch (error) { failure ??= error; }
  if (failure) throw failure;
}
// A failed attempt can use steps after a record was read, and a closed record keeps only their count.
export function withSpentSteps(record, current) {
  const spentSteps = current?.resumePayload?.spentSteps ?? current?.spentSteps;
  return spentSteps && record?.resumePayload ? { ...record, resumePayload: { ...record.resumePayload, spentSteps } } : record;
}
// Closes a claimed approval at most once. A successor approval is saved in the same store write that
// closes the claim, so a failed save keeps the claim open and a crash never leaves both approvals live.
export function approvalCloser(store, checkpointId, resolution) {
  let closed = false; let handoffFailed = false;
  const close = async successor => {
    if (successor && !closed && typeof store.handoff === 'function') {
      try { await store.handoff(checkpointId, resolution, successor); closed = true; } catch (error) { handoffFailed = true; throw error; }
      return;
    }
    if (!closed) { await store.markResumed(checkpointId, resolution); closed = true; }
    if (successor) await store.save(successor);
  };
  close.isClosed = () => closed; close.handoffFailed = () => handoffFailed;
  return close;
}
// A restarted container often gives a new process the number of the one that crashed. The start time tells them apart.
// Where the system does not report one, only the process number is compared.
async function startedAt(pid) {
  try {
    const [boot, stat] = await Promise.all([readFile('/proc/sys/kernel/random/boot_id', 'utf8'), readFile(`/proc/${pid}/stat`, 'utf8')]);
    return `${boot.trim()}:${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`;
  } catch { return null; }
}
export class InMemoryCheckpointStore {
  constructor() { this.items = Object.create(null); }
  async save(checkpoint) { if (!checkpoint?.checkpointId || this.items[checkpoint.checkpointId]) throw new Error('Invalid or duplicate checkpoint'); this.items[checkpoint.checkpointId] = copy(checkpoint); return copy(checkpoint); }
  async get(id) { return copy(this.items[id] ?? null); }
  async findByApprovalId(id) { const matches = Object.values(this.items).filter(item => String(item.approvalId) === String(id)); return copy(matches.find(item => ['pending', 'approved', 'resuming'].includes(item.status)) ?? matches[0] ?? null); }
  async listPending(filter = {}, onExpire) { const expiredRecords = []; for (const item of Object.values(this.items)) if (['pending', 'approved'].includes(item.status) && item.expiresAt && (!Number.isFinite(Date.parse(item.expiresAt)) || Date.parse(item.expiresAt) <= Date.now())) { const expired = copy(item); transition(this.items, item.checkpointId, 'expired', {}); expiredRecords.push(expired); } notifyExpired(expiredRecords, onExpire); return copy(Object.values(this.items).filter(item => ['pending', 'approved'].includes(item.status) && Object.entries(filter).every(([key, value]) => item[key] === value))); }
  async recoverResuming(id, staleMs = 30000) { const item = this.items[id]; if (!item || item.status !== 'resuming' || Date.now() - Date.parse(item.claimedAt ?? item.updatedAt) < staleMs) throw new Error('Checkpoint state conflict'); if (item.kind === 'delegation' || item.mountedReserved || (item.resumePayload?.kind === 'skill' && item.resumePayload.context?.lineage)) return transition(this.items, id, 'resumed', {}); item.status = 'approved'; item.updatedAt = new Date().toISOString(); if (item.expiresAt && Date.parse(item.expiresAt) <= Date.now()) return transition(this.items, id, 'expired', {}); return copy(item); }
  async releaseResuming(id, { spentSteps } = {}) { const item = this.items[id]; if (!item || item.status !== 'resuming') throw new Error('Checkpoint state conflict'); item.status = 'approved'; if (spentSteps !== undefined && item.resumePayload) item.resumePayload.spentSteps = spentSteps; item.updatedAt = new Date().toISOString(); if (item.expiresAt && Date.parse(item.expiresAt) <= Date.now()) return transition(this.items, id, 'expired', {}); return copy(item); }
  async markApproved(id, resolution) { return transition(this.items, id, 'approved', resolution); }
  async reserveMounted(id, reserved) {
    const item = this.items[id];
    if (item?.status !== 'resuming' || item.toolName !== 'routine.trigger') throw new Error('Checkpoint state conflict');
    item.mountedReserved = reserved;
  }
  async claimResuming(id) { return transition(this.items, id, 'resuming', this.items[id]?.resolution ?? {}); }
  async markResumed(id, resolution) { return transition(this.items, id, 'resumed', resolution); }
  async handoff(id, resolution, successor) { const previous = copy(this.items[id]); transition(this.items, id, 'resumed', resolution); try { return await this.save(successor); } catch (error) { this.items[id] = previous; throw error; } }
  async markClosed(id, status, resolution) { if (!['denied', 'expired', 'cancelled'].includes(status)) throw new Error('Invalid closed status'); return transition(this.items, id, status, resolution); }
}
export class FileCheckpointStore {
  constructor(path, options = {}) { if (typeof path !== 'string' || !path) throw new TypeError('File path required'); this.path = path; this.staleLockMs = options.staleLockMs ?? 30000; }
  async locked(fn, write = false) {
    await mkdir(dirname(this.path), { recursive: true });
    const lock = `${this.path}.lock`;
    let acquired = false;
    const nonce = randomUUID();
    // Read first, so the lock is not left without an owner while this waits.
    const started = await startedAt(process.pid);
    for (let i = 0; i < 500; i++) { try { await mkdir(lock); await writeFile(`${lock}/owner.json`, JSON.stringify({ pid: process.pid, started, nonce, timestamp: Date.now() }), { flag: 'wx', mode: 0o600 }); const current = JSON.parse(await readFile(`${lock}/owner.json`, 'utf8').catch(() => '{}')); if (current.nonce !== nonce) continue; acquired = true; break; } catch (error) { /* ENOENT: another process cleared this lock before its owner was written. */ if (!['EEXIST', 'ENOENT'].includes(error.code)) throw error; try { const info = await stat(lock); if (Date.now() - info.mtimeMs > this.staleLockMs) { const owner = JSON.parse(await readFile(`${lock}/owner.json`, 'utf8').catch(() => '{}')); let alive = false; if (Number.isInteger(owner.pid)) { try { process.kill(owner.pid, 0); alive = true; } catch (e) { if (e.code !== 'ESRCH') alive = true; } if (alive && owner.started) { const current = await startedAt(owner.pid); if (current !== null && current !== owner.started) alive = false; } } if (!alive) { const stale = `${lock}.stale.${randomUUID()}`; try { const latestInfo = await stat(lock); const latest = JSON.parse(await readFile(`${lock}/owner.json`, 'utf8').catch(() => '{}')); if (latestInfo.ino !== info.ino || latestInfo.mtimeMs !== info.mtimeMs || latest.nonce !== owner.nonce || latest.pid !== owner.pid || Date.now() - latestInfo.mtimeMs <= this.staleLockMs) continue; await rename(lock, stale); const moved = JSON.parse(await readFile(`${stale}/owner.json`, 'utf8').catch(() => '{}')); if (moved.nonce !== owner.nonce) { try { await rename(stale, lock); } catch {} } else await rm(stale, { recursive: true, force: true }); } catch (e) { if (!['ENOENT', 'EEXIST'].includes(e.code)) throw e; } } } } catch (e) { if (e.code !== 'ENOENT') throw e; } await new Promise(resolve => setTimeout(resolve, 10)); } }
    if (!acquired) throw new Error('Checkpoint store lock unavailable');
    let temp;
    try {
      let items; try { items = JSON.parse(await readFile(this.path, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; items = {}; }
      const store = new InMemoryCheckpointStore(); store.items = Object.assign(Object.create(null), items);
      const result = await fn(store);
      if (write) { temp = `${this.path}.${randomUUID()}.tmp`; const file = await open(temp, 'wx', 0o600); try { await file.writeFile(JSON.stringify(store.items)); await file.sync(); } finally { await file.close(); } await rename(temp, this.path); }
      return result;
    } finally { if (temp) await rm(temp, { force: true }); const owner = JSON.parse(await readFile(`${lock}/owner.json`, 'utf8').catch(() => '{}')); if (owner.nonce === nonce) await rm(lock, { recursive: true, force: true }); }
  }
  save(value) { return this.locked(s => s.save(value), true); }
  get(id) { return this.locked(s => s.get(id)); }
  findByApprovalId(id) { return this.locked(s => s.findByApprovalId(id)); }
  async listPending(filter, onExpire) { const expired = []; const pending = await this.locked(s => s.listPending(filter, record => expired.push(record)), true); notifyExpired(expired, onExpire); return pending; }
  recoverResuming(id, staleMs) { return this.locked(s => s.recoverResuming(id, staleMs), true); }
  releaseResuming(id, options) { return this.locked(s => s.releaseResuming(id, options), true); }
  markApproved(id, resolution) { return this.locked(s => s.markApproved(id, resolution), true); }
  reserveMounted(id, reserved) { return this.locked(s => s.reserveMounted(id, reserved), true); }
  claimResuming(id) { return this.locked(s => s.claimResuming(id), true); }
  markResumed(id, resolution) { return this.locked(s => s.markResumed(id, resolution), true); }
  handoff(id, resolution, successor) { return this.locked(s => s.handoff(id, resolution, successor), true); }
  markClosed(id, status, resolution) { return this.locked(s => s.markClosed(id, status, resolution), true); }
}
