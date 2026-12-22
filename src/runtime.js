import { randomUUID, createHash } from 'node:crypto';
import { rejectCredentials, references } from './common.js';
import { validateManifest } from './evolve.js';
import { argumentsHash, GovernedToolDispatcher } from './dispatcher.js';
import { KognitaGatewayClient } from './gateway.js';
import { EventStream, createEvent } from './agui.js';
import { GatewayApprovalAdapter } from './approvals.js';
import { SkillRegistry } from './skills.js';
import { scrub } from './step5-common.js';
const durableResume = Symbol('durableResume');
export class GovernedRuntime {
  constructor(config) {
    rejectCredentials(Object.fromEntries(Object.entries(config ?? {}).filter(([key]) => !['gateway', 'dispatcher', 'events', 'hooks', 'checkpointStore', 'approvalAdapter'].includes(key))));
    validateManifest(config?.manifest);
    if (!(config.gateway instanceof KognitaGatewayClient) || !(config.dispatcher instanceof GovernedToolDispatcher)) throw new TypeError('Kognita gateway and dispatcher are required');
    this.skillRegistry = config.skillRegistry; this.manifest = { ...config.manifest }; this.gateway = config.gateway; this.dispatcher = config.dispatcher;
    this.checkpointStore = config.checkpointStore; this.approvalAdapter = config.approvalAdapter ?? new GatewayApprovalAdapter(this.gateway);
    this.events = config.events ?? new EventStream();
    if (config.hooks?.onEvent) this.events.subscribe(config.hooks.onEvent);
  }
  emit(type, fields) { const lineage = this.lineages?.get(fields.runId); const event = createEvent(type, scrub(lineage ? { ...fields, lineage } : fields, this.credentials?.get(fields.runId)));  this.events.emit(event); return event; }
  async run({ messages, model, tools, sessionId = randomUUID(), runId = randomUUID(), workloadToken, purpose, subject, location, principalId, lineage, allowedTools, maxSteps, skill, scopes, entitlements, profileHash } = {}) {
    if (!Array.isArray(messages) || typeof model !== 'string' || !model) throw new TypeError('Messages and model are required');
    if (maxSteps !== undefined && (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > this.manifest.stepCap)) throw new TypeError('Invalid run step cap');
    if (allowedTools !== undefined && (!Array.isArray(allowedTools) || allowedTools.some(x => typeof x !== 'string'))) throw new TypeError('Invalid allowed tools');
    if (skill) {
      if (!(this.skillRegistry instanceof SkillRegistry)) throw new Error('Skill registry required');
      const activated = await this.skillRegistry.activate({ name: skill.name, version: skill.version, sha256: skill.sha256, context: { runId, sessionId, agentId: this.manifest.agentId, workloadToken, purpose, subject, scopes, entitlements }, allowedTools: allowedTools ?? [...this.dispatcher.handlers.keys()], dispatcher: this.dispatcher });
      if (activated.status !== 'activated') throw new Error('Skill activation not allowed');
      allowedTools = activated.skill.declaredTools.filter(name => this.dispatcher.handlers.has(name) && (!allowedTools || allowedTools.includes(name)));
      scopes = activated.skill.declaredPermissions.scopes; entitlements = activated.skill.declaredPermissions.entitlements;
    }
    if (allowedTools) { const allowed = new Set(allowedTools.filter(name => this.dispatcher.handlers.has(name))); allowedTools = [...allowed]; if (tools !== undefined) tools = tools.filter(tool => allowed.has(tool?.function?.name)); }
    const state = { maxSteps: maxSteps ?? this.manifest.stepCap, allowedTools: allowedTools === undefined ? undefined : [...allowedTools], messages: structuredClone(messages), model, ...(tools === undefined ? {} : { tools: structuredClone(tools) }), context: { runId, sessionId, agentId: this.manifest.agentId, useCase: this.manifest.useCase, ...(workloadToken ? { workloadToken } : {}), ...(purpose ? { purpose } : {}), ...(subject ? { subject } : {}), ...(location ? { location } : {}), ...(principalId ? { principalId } : {}), ...(profileHash ? { profileHash } : {}), ...(lineage ? { lineage: Object.freeze(structuredClone(lineage)) } : {}), ...(scopes ? { scopes: [...scopes] } : {}), ...(entitlements ? { entitlements: [...entitlements] } : {}) }, steps: 0 };
    if (workloadToken) { this.credentials ??= new Map(); this.credentials.set(runId, workloadToken); }
    if (lineage) { this.lineages ??= new Map(); this.lineages.set(runId, state.context.lineage); }
    this.emit('RUN_STARTED', { runId, sessionId, ...(lineage ? { lineage: state.context.lineage } : {}) });
    return this.loop(state);
  }
  async resumeFromCheckpoint(checkpointId, approvalTokenOrVerification, options = {}) {
    if (!this.checkpointStore) throw new Error('Checkpoint store is required');
    const record = await this.checkpointStore.get(checkpointId);
    if (!record || !['pending', 'approved'].includes(record.status)) throw new Error('Checkpoint is not pending');
    if (record.expiresAt && (!Number.isFinite(Date.parse(record.expiresAt)) || Date.parse(record.expiresAt) <= Date.now())) {
      await this.checkpointStore.markClosed(checkpointId, 'expired', {});
      throw new Error('Checkpoint expired');
    }
    if (record.agentId !== this.manifest.agentId || record.resumePayload?.state?.context?.useCase !== this.manifest.useCase || record.resumePayload?.checkpointId !== checkpointId) throw new Error('Checkpoint does not match agent or use case');
    if (record.profileHash !== this.dispatcher.handlers.get(record.toolName)?.profileHash) throw new Error('Checkpoint environment profile mismatch');
    checkResumeOptions(options, record.resumePayload.state.context);
    const context = { ...record.resumePayload.state.context, ...(options.workloadToken ? { workloadToken: options.workloadToken } : {}) };
    const verified = await this.approvalAdapter.verify({ approvalId: record.approvalId, approval: approvalTokenOrVerification, decisionId: record.decisionId, evidenceId: record.evidenceId, runId: record.runId, agentId: record.agentId, toolName: record.toolName, argumentsHash: argumentsHash(record.toolArgs) }, context);
    if (verified.decisionId !== record.decisionId || verified.evidenceId !== record.evidenceId || String(verified.approvalId) !== String(record.approvalId) || verified.runId !== record.runId || verified.agentId !== record.agentId || verified.toolName !== record.toolName || verified.argumentsHash !== argumentsHash(record.toolArgs)) throw new Error('Kognita did not verify the approval');
    if (['denied', 'expired', 'cancelled'].includes(verified.status)) { await this.checkpointStore.markClosed(checkpointId, verified.status, {}); throw new Error(`Approval ${verified.status}`); }
    if (verified.approved !== true) throw new Error('Kognita did not verify the approval');
    let started = false; let completed = false;
    try {
      return await this.resume(record.resumePayload, { ...verified, decisionId: record.decisionId, evidenceId: record.evidenceId, verification: approvalTokenOrVerification, idempotencyKey: createHash('sha256').update(`${checkpointId}:${record.decisionId}:${record.argumentsHash}`).digest('hex') }, { [durableResume]: true, workloadToken: options.workloadToken, beforeHandler: async () => { await this.checkpointStore.claimResuming(checkpointId); started = true; }, afterHandler: async () => { if (!started) return; await this.checkpointStore.markResumed(checkpointId, { decisionId: verified.decisionId, evidenceId: verified.evidenceId }); completed = true; } });
    } finally {
      if (started && !completed) await this.checkpointStore.markResumed(checkpointId, { decisionId: verified.decisionId, evidenceId: verified.evidenceId });
    }
  }
  async resume(checkpoint, approval, options = {}) {
    if ((checkpoint?.checkpointId && !options[durableResume]) || (this.checkpointStore && !options[durableResume])) throw new Error('Use resumeFromCheckpoint for durable checkpoints');
    if (!checkpoint?.state || !checkpoint.pending || !approval || typeof approval.decisionId !== 'string' || approval.decisionId !== checkpoint.pending.decisionId || approval.evidenceId !== checkpoint.pending.evidenceId || !approval.decisionId || !approval.evidenceId) throw new Error('Explicit Kognita approval is required');
    const { state, pending, toolCall, remainingCalls } = structuredClone(checkpoint);
    if (state.context.agentId !== this.manifest.agentId || state.context.useCase !== this.manifest.useCase || pending.agentId !== state.context.agentId || pending.runId !== state.context.runId || pending.toolName !== toolCall?.function?.name || pending.argumentsHash !== argumentsHash(JSON.parse(toolCall.function.arguments)) || !Number.isSafeInteger(state.steps) || state.steps < 1 || state.steps > this.manifest.stepCap || !Array.isArray(remainingCalls)) throw new Error('Checkpoint does not match run');
    if (pending.profileHash !== this.dispatcher.handlers.get(pending.toolName)?.profileHash) throw new Error('Checkpoint environment profile mismatch');
    checkResumeOptions(options, state.context);
    if (options.workloadToken) state.context.workloadToken = options.workloadToken;
    try {
      const result = await this.tool(state, toolCall, approval, options.beforeHandler, options.afterHandler);
      if (result.status === 'suspended') return await this.suspend(state, toolCall, remainingCalls, result);
      for (let i = 0; i < remainingCalls.length; i++) {
        const next = await this.tool(state, remainingCalls[i]);
        if (next.status === 'suspended') return await this.suspend(state, remainingCalls[i], remainingCalls.slice(i + 1), next);
      }
      return await this.loop(state);
    } catch (error) { this.emit('RUN_ERROR', { runId: state.context.runId, message: error.message, ...errorRefs(error) }); throw error; }
  }
  async suspend(state, toolCall, remainingCalls, result) {
    const savedState = structuredClone(state); delete savedState.context.workloadToken;
    const checkpoint = { pending: result.checkpoint, state: savedState, toolCall, remainingCalls };
    if (this.checkpointStore) {
      if (typeof result.checkpoint.approvalId !== 'string' || !result.checkpoint.approvalId) throw new Error('Missing Kognita approval ID');
      const createdAt = new Date().toISOString();
      const record = { checkpointId: randomUUID(), runId: state.context.runId, sessionId: state.context.sessionId, agentId: state.context.agentId, approvalId: result.checkpoint.approvalId, decisionId: result.decisionId, evidenceId: result.evidenceId, toolName: toolCall.function.name, toolArgs: JSON.parse(toolCall.function.arguments), redactedArguments: approvalArguments(toolCall.function.name, JSON.parse(toolCall.function.arguments), state.context.workloadToken), profileHash: result.checkpoint.profileHash, argumentsHash: result.checkpoint.argumentsHash, citations: result.citations, evolveLevel: this.manifest.authorityLevel, evolveWording: result.evolveBoundary, status: 'pending', createdAt, expiresAt: result.checkpoint.expiresAt ?? null, updatedAt: createdAt, resumePayload: checkpoint };
      checkpoint.checkpointId = record.checkpointId;
      await this.checkpointStore.save(record);
    }
    const refs = eventRefs(result);
    const eventCheckpoint = this.checkpointStore ? { checkpointId: checkpoint.checkpointId } : { checkpoint };
    this.emit('APPROVAL_REQUIRED', { runId: state.context.runId, ...eventCheckpoint, ...refs });
    this.emit('RUN_SUSPENDED', { runId: state.context.runId, ...eventCheckpoint, ...refs });
    return { status: 'suspended', checkpoint, ...refs };
  }
  async tool(state, call, approval, beforeHandler, afterHandler) {
    if (!call?.id || !call.function?.name || typeof call.function.arguments !== 'string') throw new Error('Invalid tool call');
    if (state.allowedTools && !state.allowedTools.includes(call.function.name)) throw new Error('Tool outside run allowlist');
    let args; try { args = JSON.parse(call.function.arguments); } catch { const result = { status: 'executed', failed: true, result: { error: 'Invalid tool arguments' } }; this.emit('TOOL_CALL_END', { runId: state.context.runId, toolCallId: call.id, error: result.result }); state.messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result.result) }); return result; }
    let result; try { result = await this.dispatcher.dispatch({ toolName: call.function.name, args, context: state.context, approval, beforeHandler, onDecision: refs => {
      this.emit('TOOL_CALL_START', { runId: state.context.runId, toolCallId: call.id, toolName: call.function.name, ...refs });
      this.emit('TOOL_CALL_ARGS', { runId: state.context.runId, toolCallId: call.id, args: approvalArguments(call.function.name, args, state.context.workloadToken), ...refs });
    } }); } catch (error) { if ((beforeHandler && error.validationFailed) || (!error.handlerFailed && !error.validationFailed)) throw error; result = { status: 'executed', failed: true, result: { error: error.message, ...eventRefs(error) }, ...eventRefs(error) }; }
    if (result.status === 'executed') {
      if (afterHandler) await afterHandler();
      this.emit('TOOL_CALL_END', { runId: state.context.runId, toolCallId: call.id, ...(result.failed ? { error: result.result } : {}), ...eventRefs(result), ...(Array.isArray(result.result?.sourceCitations) ? { sourceCitations: result.result.sourceCitations } : {}) });
      state.messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result.result) ?? 'null' });
    }
    return result;
  }
  async loop(state) {
    try {
      while (state.steps < (state.maxSteps ?? this.manifest.stepCap)) {
        state.steps++;
        const response = await this.gateway.complete({ model: state.model, messages: state.messages, ...(state.tools === undefined ? {} : { tools: state.tools }) }, state.context);
        const refs = { ...references(response), evolveBoundary: 'Always do' };
        const message = response.choices[0].message;
        state.messages.push(message);
        if (typeof message.content === 'string' && message.content) {
          const messageId = randomUUID();
          this.emit('TEXT_MESSAGE_START', { runId: state.context.runId, messageId, ...refs });
          this.emit('TEXT_MESSAGE_CONTENT', { runId: state.context.runId, messageId, delta: message.content, ...refs });
          this.emit('TEXT_MESSAGE_END', { runId: state.context.runId, messageId, ...refs });
        }
        const calls = message.tool_calls ?? [];
        if (!Array.isArray(calls)) throw new Error('Invalid tool calls');
        if (!calls.length) { this.emit('RUN_FINISHED', { runId: state.context.runId, ...refs }); return { status: 'finished', message, ...refs }; }
        for (let i = 0; i < calls.length; i++) {
          const result = await this.tool(state, calls[i]);
          if (result.status === 'suspended') return await this.suspend(state, calls[i], calls.slice(i + 1), result);
        }
      }
      throw new Error('Run step cap exceeded');
    } catch (error) { this.emit('RUN_ERROR', { runId: state.context.runId, message: error.message, ...errorRefs(error) }); throw error; }
  }
}
function eventRefs(value) { return { decisionId: value.decisionId, evidenceId: value.evidenceId, citations: value.citations, evolveBoundary: value.evolveBoundary }; }
function errorRefs(error) { return error.decisionId ? eventRefs(error) : {}; }

function checkResumeOptions(options, context) { for (const key of ['purpose', 'subject', 'location', 'principalId']) if (options[key] !== undefined && options[key] !== context[key]) throw new Error(`Resume ${key} mismatch`); }

function approvalArguments(tool, args, workloadToken) {
  const sensitive = /secret|token|password|authorization|cookie|api.?key|private.?key|credential/i;
  const clean = value => value.replace(/-----BEGIN [^-\r\n]+-----[\s\S]*?(?:-----END [^-\r\n]+-----|$)/gi, '[redacted]').replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [redacted]').replace(/\b(?:password|passwd|secret|token|api[_ -]?key|private[_ -]?key|credential|authorization|key)\b\s*["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '[redacted]').replace(/\b(?:sk|pk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]+\b/g, '[redacted]').split(workloadToken || '\0').join('[redacted]');
  const safe = (value, key = '') => { if (sensitive.test(key)) return typeof value === 'string' && value.startsWith('secret://') ? value : '[redacted]'; if (Array.isArray(value)) return value.map(v => safe(v)); if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k,safe(v,k)])); return typeof value === 'string' ? clean(value) : value; };
  if (tool === 'propose') { const payload = JSON.stringify(safe(args.payload)); return { kind: args.kind, payloadBytes: Buffer.byteLength(JSON.stringify(args.payload)), payloadPreview: payload.slice(0, 8192), truncated: payload.length > 8192 }; }
  if (tool === 'file_write' && typeof args.content === 'string') { const { content, ...rest } = args; const preview = content.replace(/-----BEGIN [^-\r\n]+-----[\s\S]*?(?:-----END [^-\r\n]+-----|$)/gi, '[redacted]').replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [redacted]').replace(/\b(?:password|passwd|secret|token|api[_ -]?key|private[_ -]?key|credential|authorization|key)\b\s*["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '[redacted]').replace(/\b(?:sk|pk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]+\b/g, '[redacted]').replace(/\b[A-Za-z0-9+/_=-]{24,}\b/g, '[redacted]'); return { ...safe(rest), contentBytes: Buffer.byteLength(content), contentPreview: clean(preview).slice(0, 8192), truncated: preview.length > 8192, contentHash: createHash('sha256').update(content).digest('hex') }; }
  if (tool === 'shell_execute' || tool === 'shell_exec') { const { secrets, ...rest } = args; return { ...safe(rest), ...(secrets ? { secrets: Object.fromEntries(Object.entries(secrets).map(([k,v]) => [k, typeof v === 'string' && v.startsWith('secret://') ? v : '[redacted]'])) } : {}) }; }
  if (tool === 'browser_fetch') { const { headers, secretHeaders, ...rest } = args; return { ...safe(rest), ...(headers ? { headerNames: Object.keys(headers) } : {}), ...(secretHeaders ? { secretHeaders: Object.fromEntries(Object.entries(secretHeaders).map(([k,v]) => [k, typeof v === 'string' && v.startsWith('secret://') ? v : '[redacted]'])) } : {}) }; }
  return safe(args);
}
