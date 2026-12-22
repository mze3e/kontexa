import { validateUrl, rejectCredentials, contextHeaders, references, request } from './common.js';
export class KognitaGatewayError extends Error { constructor(message, options) { super(message, options); this.name = 'KognitaGatewayError'; } }
export class KognitaGatewayClient {
  constructor(config = {}) {
    rejectCredentials(config);
    try { this.url = validateUrl(config.gatewayUrl); } catch (cause) { throw new KognitaGatewayError('Invalid Kognita gateway configuration', { cause }); }
    this.timeoutMs = config.timeoutMs ?? 10000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) throw new KognitaGatewayError('Invalid timeout');
  }
  async complete(body, context = {}) {
    try {
      rejectCredentials(body);
      const response = await request(`${this.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...contextHeaders(context) }, body: JSON.stringify(body) }, this.timeoutMs);
      if (!response.ok) throw new Error(`Gateway returned HTTP ${response.status}`);
      const data = await response.json();
      references(data);
      if (!Array.isArray(data.choices) || !data.choices[0]?.message) throw new Error('Invalid completion');
      return data;
    } catch (cause) { throw new KognitaGatewayError('Kognita gateway request failed', { cause }); }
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
