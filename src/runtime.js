import { randomUUID } from 'node:crypto';
import { rejectCredentials, references } from './common.js';
import { validateManifest } from './evolve.js';
import { argumentsHash, GovernedToolDispatcher } from './dispatcher.js';
import { KognitaGatewayClient } from './gateway.js';
import { EventStream, createEvent } from './agui.js';
export class GovernedRuntime {
  constructor(config) {
    rejectCredentials(Object.fromEntries(Object.entries(config ?? {}).filter(([key]) => !['gateway', 'dispatcher', 'events', 'hooks'].includes(key))));
    validateManifest(config?.manifest);
    if (!(config.gateway instanceof KognitaGatewayClient) || !(config.dispatcher instanceof GovernedToolDispatcher)) throw new TypeError('Kognita gateway and dispatcher are required');
    this.manifest = { ...config.manifest }; this.gateway = config.gateway; this.dispatcher = config.dispatcher;
    this.events = config.events ?? new EventStream();
    if (config.hooks?.onEvent) this.events.subscribe(config.hooks.onEvent);
  }
  emit(type, fields) { const event = createEvent(type, fields); this.events.emit(event); return event; }
  async run({ messages, model, tools, sessionId = randomUUID(), runId = randomUUID(), workloadToken } = {}) {
    if (!Array.isArray(messages) || typeof model !== 'string' || !model) throw new TypeError('Messages and model are required');
    const state = { messages: structuredClone(messages), model, ...(tools === undefined ? {} : { tools: structuredClone(tools) }), context: { runId, sessionId, agentId: this.manifest.agentId, useCase: this.manifest.useCase, ...(workloadToken ? { workloadToken } : {}) }, steps: 0 };
    this.emit('RUN_STARTED', { runId, sessionId });
    return this.loop(state);
  }
  async resume(checkpoint, approval, options = {}) {
    if (!checkpoint?.state || !checkpoint.pending || !approval || typeof approval.decisionId !== 'string' || approval.decisionId !== checkpoint.pending.decisionId || approval.evidenceId !== checkpoint.pending.evidenceId || !approval.decisionId || !approval.evidenceId) throw new Error('Explicit Kognita approval is required');
    const { state, pending, toolCall, remainingCalls } = structuredClone(checkpoint);
    if (state.context.agentId !== this.manifest.agentId || state.context.useCase !== this.manifest.useCase || pending.agentId !== state.context.agentId || pending.runId !== state.context.runId || pending.toolName !== toolCall?.function?.name || pending.argumentsHash !== argumentsHash(JSON.parse(toolCall.function.arguments)) || !Number.isSafeInteger(state.steps) || state.steps < 1 || state.steps > this.manifest.stepCap || !Array.isArray(remainingCalls)) throw new Error('Checkpoint does not match run');
    if (options.workloadToken) state.context.workloadToken = options.workloadToken;
    try {
      const result = await this.tool(state, toolCall, approval);
      if (result.status === 'suspended') return this.suspend(state, toolCall, remainingCalls, result);
      for (let i = 0; i < remainingCalls.length; i++) {
        const next = await this.tool(state, remainingCalls[i]);
        if (next.status === 'suspended') return this.suspend(state, remainingCalls[i], remainingCalls.slice(i + 1), next);
      }
      return await this.loop(state);
    } catch (error) { this.emit('RUN_ERROR', { runId: state.context.runId, message: error.message, ...errorRefs(error) }); throw error; }
  }
  suspend(state, toolCall, remainingCalls, result) {
    const savedState = structuredClone(state); delete savedState.context.workloadToken;
    const checkpoint = { pending: result.checkpoint, state: savedState, toolCall, remainingCalls };
    const refs = eventRefs(result);
    this.emit('APPROVAL_REQUIRED', { runId: state.context.runId, checkpoint, ...refs });
    this.emit('RUN_SUSPENDED', { runId: state.context.runId, checkpoint, ...refs });
    return { status: 'suspended', checkpoint, ...refs };
  }
  async tool(state, call, approval) {
    if (!call?.id || !call.function?.name || typeof call.function.arguments !== 'string') throw new Error('Invalid tool call');
    const args = JSON.parse(call.function.arguments);
    const result = await this.dispatcher.dispatch({ toolName: call.function.name, args, context: state.context, approval, onDecision: refs => {
      this.emit('TOOL_CALL_START', { runId: state.context.runId, toolCallId: call.id, toolName: call.function.name, ...refs });
      this.emit('TOOL_CALL_ARGS', { runId: state.context.runId, toolCallId: call.id, args, ...refs });
    } });
    if (result.status === 'executed') {
      this.emit('TOOL_CALL_END', { runId: state.context.runId, toolCallId: call.id, ...eventRefs(result) });
      state.messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result.result) ?? 'null' });
    }
    return result;
  }
  async loop(state) {
    try {
      while (state.steps < this.manifest.stepCap) {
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
          if (result.status === 'suspended') return this.suspend(state, calls[i], calls.slice(i + 1), result);
        }
      }
      throw new Error('Run step cap exceeded');
    } catch (error) { this.emit('RUN_ERROR', { runId: state.context.runId, message: error.message, ...errorRefs(error) }); throw error; }
  }
}
function eventRefs(value) { return { decisionId: value.decisionId, evidenceId: value.evidenceId, citations: value.citations, evolveBoundary: value.evolveBoundary }; }
function errorRefs(error) { return error.decisionId ? eventRefs(error) : {}; }
