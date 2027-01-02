import { bearer, headerText, validateUrl, rejectCredentials, contextHeaders, references, request } from './common.js';
import { statedOutcomes, strongestOutcome } from './evolve.js';
// Where model calls go. mode is 'kognita' or 'local', and the runtime refuses to mix them.
export class ModelClient { get mode() { throw new TypeError('A model connection must state its mode'); } }
export class KognitaGatewayError extends Error { constructor(message, options) { super(message, options); this.name = 'KognitaGatewayError'; } }
export class ModelHold extends KognitaGatewayError {
  constructor(data) {
    super('Model approval required');
    Object.assign(this, references(data), { approvalId: data.approvalId, expiresAt: data.expiresAt });
  }
}
export class KognitaGatewayClient extends ModelClient {
  #delegationId;
  get mode() { return 'kognita'; }
  constructor(config = {}) {
    super(); rejectCredentials(config);
    if (config.delegationId !== undefined &&
        (typeof config.delegationId !== 'string' || !config.delegationId.trim() || /[\r\n]/.test(config.delegationId))) {
      throw new TypeError('Invalid gateway delegation');
    }
    this.#delegationId = config.delegationId;
    try { this.url = validateUrl(config.gatewayUrl); } catch (cause) { throw new KognitaGatewayError('Invalid Kognita gateway configuration', { cause }); }
    const endpoint = new URL(this.url);
    if (this.delegated && endpoint.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname))
      throw new KognitaGatewayError('Delegated gateway requires HTTPS outside loopback');
    this.timeoutMs = config.timeoutMs ?? 10000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) throw new KognitaGatewayError('Invalid timeout');
  }
  get delegated() { return Boolean(this.#delegationId); }
  matchesDelegation(id) { return Boolean(id) && id === this.#delegationId; }
  async openRun(context = {}) {
    const endpoint = new URL(this.url);
    if (!this.delegated || context.runId !== undefined || (endpoint.protocol !== 'https:' &&
        !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname))) {
      throw new KognitaGatewayError('Invalid delegated run configuration');
    }
    const headers = { agent_name: context.agentId, agent_credential: context.workloadToken,
      delegation_id: this.#delegationId, principal: context.principalId, purpose: context.purpose,
      'x-kognita-governance': 'required', 'content-type': 'application/json' };
    if (Object.values(headers).some(value => typeof value !== 'string' || !value.trim() ||
        /[\r\n]/.test(value))) throw new KognitaGatewayError('Incomplete run identity');
    try {
      const response = await request(this.url + '/v1/runs', { method: 'POST', headers, body: '{}' }, this.timeoutMs);
      if (response.status !== 200 || response.headers.get('x-kognita-governance') !== 'required')
        throw new Error('Run refused');
      const data = await response.json();
      if (typeof data?.runId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(data.runId))
        throw new Error('Invalid run ID');
      return data.runId;
    } catch { throw new KognitaGatewayError('Unable to open delegated run'); }
  }
  async complete(body, context = {}) {
    try {
      rejectCredentials(body);
      const headers = this.#delegationId ? {
        agent_name: context.agentId, agent_credential: context.workloadToken,
        delegation_id: this.#delegationId, principal: context.principalId, purpose: context.purpose,
        run_id: context.runId, 'x-kognita-governance': 'required'
      } : contextHeaders(context);
      if (this.#delegationId && Object.values(headers).some(value =>
        typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value))) throw new Error('Incomplete delegated model identity');
      if (this.#delegationId) { bearer(context.workloadToken); for (const [name, value] of Object.entries(headers)) if (name !== 'agent_credential') headerText(value, name); }
      const response = await request(`${this.url}/v1/chat/completions`, { method: 'POST',
        headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }, this.timeoutMs);
      if (this.delegated && response.status === 403 && response.headers.get('x-kognita-governance') === 'required') {
        const data = await response.json();
        const hold = data?.governance;
        if (hold?.outcome === 'HUMAN_APPROVAL' && data.outcome === hold.outcome &&
            strongestOutcome(statedOutcomes(data)) === 'HUMAN_APPROVAL' &&
            typeof hold.approvalId === 'string' && /^[1-9][0-9]*$/.test(hold.approvalId) &&
            typeof hold.expiresAt === 'string' && Number.isFinite(Date.parse(hold.expiresAt)))
          throw new ModelHold(hold);
      }
      if (!response.ok) throw new Error(`Gateway returned HTTP ${response.status}`);
      const data = await response.json();
      if (this.#delegationId && (response.headers.get('x-kognita-governance') !== 'required' ||
          data?.governance?.outcome !== 'ALLOW')) throw new Error('Missing gateway attestation');
      references(data);
      const outcomes = statedOutcomes(data);
      if (outcomes.length && strongestOutcome(outcomes) !== 'ALLOW') throw new Error('Kognita did not allow the model call');
      if (!Array.isArray(data.choices) || !data.choices[0]?.message) throw new Error('Invalid completion');
      return data;
    } catch (cause) { if (cause instanceof ModelHold) throw cause; throw new KognitaGatewayError('Kognita gateway request failed', { cause }); }
  }
  async approvalRequest(approvalId, action, body, context = {}) {
    if (!((typeof approvalId === 'string' && approvalId.trim()) || (typeof approvalId === 'number' && Number.isSafeInteger(approvalId) && approvalId >= 0)) || !['verify', 'decision'].includes(action)) throw new TypeError('Invalid approval request');
    try {
      const response = await request(`${this.url}/v1/approvals/${encodeURIComponent(approvalId)}/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', ...contextHeaders(context) }, body: JSON.stringify(body) }, this.timeoutMs);
      if (!response.ok) throw new Error(`Gateway returned HTTP ${response.status}`);
      return await response.json();
    } catch (cause) { throw new KognitaGatewayError('Kognita approval request failed', { cause }); }
  }
  async health() {
    try {
      let response = await request(`${this.url}/health`, {}, this.timeoutMs);
      if (response.status === 404 || response.status === 405) response = await request(`${this.url}/v1/models`, {}, this.timeoutMs);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return true;
    } catch (cause) { throw new KognitaGatewayError('Kognita gateway health check failed', { cause }); }
  }
}
