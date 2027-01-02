import { checkApprovals, checkStores, keepApprovals } from './step5-common.js';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { visible } from './common.js';
import { AUTHORITY_LEVELS } from './evolve.js';
import { withSpentSteps } from './checkpoints.js';

export function ApprovalCard(checkpoint) {
  return { checkpointId: checkpoint.checkpointId, approvalId: checkpoint.approvalId, decisionId: checkpoint.decisionId, evidenceId: checkpoint.evidenceId, agentId: checkpoint.agentId, runId: checkpoint.runId, toolName: checkpoint.toolName, argumentSummary: Object.keys(checkpoint.toolArgs && typeof checkpoint.toolArgs === 'object' ? checkpoint.toolArgs : {}).map(key => visible(String(key)).slice(0, 100)).slice(0, 20), argumentsHash: checkpoint.argumentsHash ?? checkpoint.resumePayload?.pending?.argumentsHash, citations: checkpoint.citations ?? [], redactedArguments: checkpoint.redactedArguments ?? Object.fromEntries(Object.keys(checkpoint.toolArgs ?? {}).map(key => [visible(key), '[redacted]'])), evolveWording: checkpoint.evolveWording, evolveLevel: checkpoint.evolveLevel, status: checkpoint.status, createdAt: checkpoint.createdAt, expiresAt: checkpoint.expiresAt };
}
export class PythonApprovalAdapter {
  constructor({ pythonExecutable = 'python3', module = 'kontexa.approval_bridge', timeoutMs = 10000, env = process.env, transport } = {}) {
    if (typeof pythonExecutable !== 'string' || !pythonExecutable || typeof module !== 'string' || !module || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || (transport !== undefined && typeof transport !== 'function')) throw new TypeError('Invalid Python approval adapter configuration');
    Object.assign(this, { pythonExecutable, module, timeoutMs, env, transport });
  }
  async invoke(action, request, context, humanCredential) {
    const payload = { action, request, context, ...(humanCredential === undefined ? {} : { humanCredential }) };
    const result = await (this.transport ? this.transport(payload) : this.spawn(payload));
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid Kognita approval response');
    const keys = action === 'verify' ? ['decisionId', 'evidenceId', 'runId', 'agentId', 'toolName', 'argumentsHash'] : ['decisionId', 'evidenceId', 'toolName', 'argumentsHash', 'decision'];
    for (const key of keys) if (result[key] !== request[key]) throw new Error('Kognita approval mismatch');
    if (result.approvalId == null || String(result.approvalId) !== String(request.approvalId) || (action === 'verify' ? result.approved !== true && !['denied', 'expired', 'cancelled'].includes(result.status) : result.accepted !== true)) throw new Error('Kognita rejected approval request');
    return { ...result, approvalId: String(result.approvalId) };
  }
  verify(request, context) { return this.invoke('verify', request, context); }
  decide(request, context, humanCredential) { return this.invoke('decide', request, context, humanCredential); }
  spawn(payload) {
    return new Promise((resolve, reject) => {
      const child = spawn(this.pythonExecutable, ['-m', this.module], { env: this.env, stdio: ['pipe', 'pipe', 'ignore'] });
      let output = ''; let settled = false;
      const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); if (error) reject(error); else resolve(value); };
      const timer = setTimeout(() => { child.kill('SIGKILL'); finish(new Error('Python approval bridge timed out')); }, this.timeoutMs);
      child.on('error', () => finish(new Error('Python approval bridge failed')));
      child.stdin.on('error', () => finish(new Error('Python approval bridge failed')));
      child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => { output += chunk; if (output.length > 1048576) { child.kill('SIGKILL'); finish(new Error('Python approval response too large')); } });
      child.on('close', code => { if (code !== 0) return finish(new Error('Python approval bridge failed')); try { finish(null, JSON.parse(output)); } catch { finish(new Error('Invalid Python approval response')); } });
      try { child.stdin.end(JSON.stringify(payload)); } catch { child.kill('SIGKILL'); finish(new Error('Invalid Python approval request')); }
    });
  }
}
export class GatewayApprovalAdapter {
  constructor(gateway) { if (!gateway?.approvalRequest) throw new TypeError('Gateway required'); this.gateway = gateway; }
  async verify(request, context) {
    const result = await this.gateway.approvalRequest(request.approvalId, 'verify', request, context);
    for (const key of ['decisionId', 'evidenceId', 'runId', 'agentId', 'toolName', 'argumentsHash']) if (result?.[key] !== request[key]) throw new Error('Kognita approval verification mismatch');
    if (String(result.approvalId) !== String(request.approvalId) || (result.approved !== true && !['denied', 'expired', 'cancelled'].includes(result.status))) throw new Error('Kognita did not verify the approval');
    return result;
  }
  async decide(request, context, humanCredential) {
    const result = await this.gateway.approvalRequest(request.approvalId, 'decision', { ...request, ...(humanCredential === undefined ? {} : { humanCredential }) }, context);
    for (const key of ['decisionId', 'evidenceId', 'toolName', 'argumentsHash', 'decision']) if (result?.[key] !== request[key]) throw new Error('Kognita decision mismatch');
    if (String(result.approvalId) !== String(request.approvalId) || result.accepted !== true) throw new Error('Kognita rejected the decision');
    return result;
  }
}
function isDelegation(record) { return record?.kind === 'delegation' || record?.resumePayload?.kind === 'delegation' || record?.toolName === 'agent.delegate'; }
function recordLineage(record) { return record?.resumePayload?.context?.lineage ?? record?.resumePayload?.state?.context?.lineage; }
export class ApprovalInbox {
  constructor({ checkpointStore, gateway, approvalAdapter, resume, runtime, workloadTokenProvider, routineRunner, delegationRunner }) {
    if (!checkpointStore || (!gateway && !approvalAdapter)) throw new TypeError('Checkpoint store and approval adapter required');
    const runtimes = [runtime, routineRunner?.runtime, delegationRunner?.runtime].filter(Boolean);
    const mode = gateway?.mode ?? runtimes[0]?.mode ?? approvalAdapter?.mode ?? 'kognita';
    const own = runtimes[0]?.dispatcher?.approvals ?? (runtimes.length ? undefined : approvalAdapter);
    if (runtimes.some(item => (item.mode ?? 'kognita') !== mode || (mode === 'local' && item.dispatcher.approvals !== own))) throw new TypeError('The approvals do not match the connection mode');
    approvalAdapter = checkApprovals(mode, own, approvalAdapter ?? (mode === 'local' ? own : new GatewayApprovalAdapter(gateway)));
    if (mode === 'local' && approvalAdapter.mode !== 'local') throw new TypeError('The approvals do not match the connection mode');
    Object.assign(this, { checkpointStore, approvalAdapter, workloadTokenProvider, routineRunner, delegationRunner, runtime: runtime ?? routineRunner?.runtime ?? delegationRunner?.runtime });
    checkStores(mode, checkpointStore, approvalAdapter); keepApprovals(this, mode);
    this.customResume = typeof resume === 'function';
    this.resume = resume ?? (this.runtime ? (id, proof) => this.#resumeRecord(id, proof) : undefined);
  }
  // Returns the missing piece of the resume route, so an approval is refused before it is recorded.
  #missingRoute(record) {
    if (record?.resumePayload?.kind === 'routine' || record?.toolName === 'routine.trigger') return this.routineRunner ? null : 'Routine runner required';
    if (isDelegation(record) || recordLineage(record)) return this.delegationRunner ? null : 'Delegation runner required';
    return this.runtime ? null : 'Server-side resume is not configured';
  }
  async #resumeRecord(id, proof) {
    const record = await this.checkpointStore.get(id);
    const missing = this.#missingRoute(record); if (missing) throw new Error(missing);
    const provided = await this.workloadTokenProvider?.(id);
    const workloadToken = typeof provided === 'string' ? provided : provided?.workloadToken;
    const childWorkloadToken = typeof provided === 'object' && provided ? provided.childWorkloadToken : undefined;
    if (record?.resumePayload?.kind === 'routine' || record?.toolName === 'routine.trigger') return this.routineRunner.resumeTrigger(id, { workloadToken, approval: proof });
    if (isDelegation(record)) return this.delegationRunner.resumeDelegation({ checkpointId: id, approvalId: record.approvalId, workloadToken, childWorkloadToken, approval: proof });
    if (recordLineage(record) && this.runtime?.mode === 'local') return this.delegationRunner.resumeChild({ checkpointId: id, approvalId: record.approvalId, approval: proof });
    if (recordLineage(record)) {
      if (!childWorkloadToken || childWorkloadToken === workloadToken) throw new Error('Distinct child workload token required');
      return this.delegationRunner.resumeChild({ checkpointId: id, childWorkloadToken, approvalId: record.approvalId, approval: proof });
    }
    return this.runtime.resumeFromCheckpoint(id, proof, { workloadToken });
  }
  releaseClosed(record) { this.delegationRunner?.releaseReservation(record); if (!isDelegation(record)) this.runtime?.dispatcher.releaseRun?.(record.runId); }
  async list(filter) { return (await this.checkpointStore.listPending(filter, record => this.releaseClosed(record))).map(ApprovalCard); }
  async get(id) { let record = await this.checkpointStore.get(id); if (record && ['pending', 'approved'].includes(record.status) && record.expiresAt && (!Number.isFinite(Date.parse(record.expiresAt)) || Date.parse(record.expiresAt) <= Date.now())) { this.releaseClosed(withSpentSteps(record, await this.checkpointStore.markClosed(id, 'expired', {}))); record = await this.checkpointStore.get(id); } return record ? ApprovalCard(record) : null; }
  async decide(id, decision, identity) {
    if (!identity || typeof identity.name !== 'string' || !identity.name.trim()) throw new Error('Authenticated approver required');
    if (!decision || !['approve', 'deny'].includes(decision.decision)) throw new TypeError('Invalid decision');
    const record = await this.checkpointStore.get(id);
    if (!record) { const error = new Error('Checkpoint not found'); error.statusCode = 404; throw error; }
    if (record.status !== 'pending' && !(record.status === 'approved' && decision.decision === 'approve')) { const error = new Error('Checkpoint is not pending'); error.statusCode = 409; throw error; }
    if (record.expiresAt && (!Number.isFinite(Date.parse(record.expiresAt)) || Date.parse(record.expiresAt) <= Date.now())) { this.releaseClosed(withSpentSteps(record, await this.checkpointStore.markClosed(id, 'expired', {}))); throw new Error('Checkpoint expired'); }
    const missing = decision.decision !== 'approve' ? null : typeof this.resume !== 'function' ? 'Server-side resume is not configured' : this.customResume ? null : this.#missingRoute(record);
    if (missing) { const error = new Error(missing); error.statusCode = 503; throw error; }
    const context = record.resumePayload?.state?.context ?? record.resumePayload?.context ?? { agentId: record.agentId, runId: record.runId, sessionId: record.sessionId };
    const result = record.status === 'approved' ? record.resolution : await this.approvalAdapter.decide({ approvalId: record.approvalId, decision: decision.decision, approver: identity.name, decisionId: record.decisionId, evidenceId: record.evidenceId, runId: record.runId, agentId: record.agentId, toolName: record.toolName, argumentsHash: record.argumentsHash ?? record.resumePayload?.pending?.argumentsHash }, context, identity.credential);
    if (decision.decision === 'deny') { this.releaseClosed(withSpentSteps(record, await this.checkpointStore.markClosed(id, 'denied', { decisionId: result.decisionId, evidenceId: result.evidenceId }))); }
    else {
      if (record.status === 'pending') await this.checkpointStore.markApproved(id, { ...Object.fromEntries(['approvalId', 'decision', 'accepted', 'decisionId', 'evidenceId', 'runId', 'agentId', 'toolName', 'argumentsHash'].filter(key => result[key] !== undefined).map(key => [key, result[key]])), ...(result.approval !== undefined ? { approval: result.approval } : {}) });
      try { const run = await this.resume(id, record.status === 'approved' ? (record.resolution?.approval ?? result.approval ?? record.resolution ?? result) : (result.approval ?? result)); return run?.status === 'failed' ? { ...result, approvalOutcome: 'approved', runOutcome: 'error', retryable: run.retryable === true, run } : { ...result, approvalOutcome: 'approved', runOutcome: 'resumed', run }; } catch { const current = await this.checkpointStore.get(id); return { ...result, approvalOutcome: 'approved', runOutcome: 'error', retryable: current?.status === 'approved' || current?.status === 'pending' }; }
    }
    return result;
  }
}
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
function html(cards, csrf) {
  const rows = cards.map(card => `<article><h2>${escape(card.toolName)}</h2><p>${escape(card.evolveWording)} | ${escape(card.evolveLevel)}</p><p>Approval: ${escape(card.approvalId)} | Decision: ${escape(card.decisionId)} | ${String(card.evidenceId).startsWith('not-evidence:') ? 'Local approval, not evidence' : `Evidence: ${escape(card.evidenceId)}`}</p><p>Agent: ${escape(card.agentId)} | Run: ${escape(card.runId)}</p><p>Arguments: ${escape(JSON.stringify(card.redactedArguments))}</p><p>Arguments hash: ${escape(card.argumentsHash)}</p><p>Citations: ${escape(card.citations.join(', '))}</p><button data-id="${escape(card.checkpointId)}" data-decision="approve">Approve</button><button data-id="${escape(card.checkpointId)}" data-decision="deny">Deny</button></article>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Approvals</title></head><body><h1>Approvals</h1><p>Boundaries: ${['Always do', 'Ask first', 'Never do'].map(escape).join(', ')}. Authority: ${Object.keys(AUTHORITY_LEVELS).map(escape).join(', ')}.</p>${rows}<script>document.addEventListener('click',async e=>{if(!e.target.matches('button[data-id]'))return; const r=await fetch('/approvals/'+encodeURIComponent(e.target.dataset.id)+'/decision',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':${JSON.stringify(csrf)}},body:JSON.stringify({decision:e.target.dataset.decision})}); alert(r.ok?'Decision recorded':'Decision failed'); if(r.ok)location.reload();});</script></body></html>`;
}
export function createApprovalInboxHandler(options) {
  const inbox = options instanceof ApprovalInbox ? options : new ApprovalInbox(options);
  const authenticate = options.authenticate;
  const secret = randomBytes(32);
  const sign = (nonce, name) => createHmac('sha256', secret).update(JSON.stringify([nonce, name])).digest('hex');
  return async (req, res) => {
    const send = (status, value, type = 'application/json; charset=utf-8') => { res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "frame-ancestors 'none'", 'x-frame-options': 'DENY'  }); res.end(type.startsWith('application/json') ? JSON.stringify(value) : value); };
    try {
      if (typeof authenticate !== 'function') return send(401, { error: 'Authentication required' });
      const identity = await authenticate(req);
      if (!identity || typeof identity.name !== 'string' || !identity.name.trim()) return send(401, { error: 'Authentication required' });
      const path = new URL(req.url, 'http://localhost').pathname;
      if (req.method === 'GET' && path === '/approvals/ui') { const nonce = randomBytes(32).toString('hex'); const token = `${nonce}.${sign(nonce, identity.name)}`; res.setHeader('set-cookie', `kontexa_csrf=${token}; Path=/approvals; HttpOnly; SameSite=Strict`); return send(200, html(await inbox.list(), token), 'text/html; charset=utf-8'); }
      if (req.method === 'GET' && path === '/approvals') return send(200, await inbox.list());
      const match = /^\/approvals\/([^/]+)(\/decision)?$/.exec(path);
      if (!match) return send(404, { error: 'Not found' });
      const id = decodeURIComponent(match[1]);
      if (req.method === 'GET' && !match[2]) { const card = await inbox.get(id); return send(card ? 200 : 404, card ?? { error: 'Not found' }); }
      if (req.method === 'POST' && match[2]) {
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return send(415, { error: 'JSON required' });
        let expected; try { expected = new URL(options.origin); } catch { return send(403, { error: 'Origin configuration required' }); }
        if (req.headers.origin !== expected.origin || req.headers.host !== expected.host) return send(403, { error: 'Origin or host mismatch' });
        const token = req.headers['x-csrf-token']; const cookie = /(?:^|;\s*)kontexa_csrf=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
        if (typeof token !== 'string' || token !== cookie || !/^[0-9a-f]{64}\.[0-9a-f]{64}$/.test(token)) return send(403, { error: 'Invalid CSRF token' });
        const [nonce, signature] = token.split('.'); if (!timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(sign(nonce, identity.name), 'hex'))) return send(403, { error: 'Invalid CSRF token' });
        const chunks = []; let size = 0; for await (const chunk of req) { size += chunk.length; if (size > 65536) return send(413, { error: 'Request too large' }); chunks.push(chunk); }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!body || Array.isArray(body) || typeof body !== 'object' || Object.keys(body).some(key => !['decision', 'approver'].includes(key))) return send(400, { error: 'Invalid fields' });
        const outcome = await inbox.decide(id, body, identity); return send(outcome.runOutcome === 'error' ? 503 : 200, { accepted: outcome.runOutcome !== 'error', decision: body.decision, checkpointId: id, runOutcome: outcome.runOutcome, ...(outcome.runOutcome === 'error' ? { retryable: outcome.retryable === true } : {}) });
      }
      return send(405, { error: 'Method not allowed' });
    } catch (error) { const status = error.statusCode ?? (error.name === 'KognitaGatewayError' ? 502 : error.message === 'Checkpoint state conflict' ? 409 : 400); return send(status, { error: status >= 500 ? 'Approval service unavailable' : error.message }); }
  };
}
