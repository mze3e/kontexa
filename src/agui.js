export const EVENT_TYPES = Object.freeze(['RUN_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'APPROVAL_REQUIRED', 'RUN_SUSPENDED', 'RUN_FINISHED', 'RUN_ERROR']);
export function createEvent(type, fields = {}) {
  if (!EVENT_TYPES.includes(type)) throw new TypeError('Unknown event type');
  return { ...fields, type };
}
export class EventStream {
  constructor() { this.listeners = new Set(); this.iterators = new Set(); this.closed = false; }
  subscribe(listener) { if (typeof listener !== 'function') throw new TypeError('Listener required'); this.listeners.add(listener); return () => this.listeners.delete(listener); }
  emit(event) {
    if (this.closed) { if (event?.type === 'RUN_STARTED') throw new Error('Event stream closed'); return; } // A run in progress keeps its result.
    for (const listener of this.listeners) { try { listener(event); } catch { /* Observers cannot interrupt a run. */ } }
    for (const state of this.iterators) { if (state.waiter) { const resolve = state.waiter; state.waiter = null; resolve({ value: event, done: false }); } else state.queue.push(event); }
  }
  close() { this.closed = true; for (const state of this.iterators) if (state.waiter) { state.waiter({ done: true }); state.waiter = null; } }
  [Symbol.asyncIterator]() {
    const state = { queue: [], waiter: null }; this.iterators.add(state); const stream = this;
    return { next() { if (state.queue.length) return Promise.resolve({ value: state.queue.shift(), done: false }); if (stream.closed) return Promise.resolve({ done: true }); if (state.waiter) return Promise.reject(new Error('Concurrent next calls are not supported')); return new Promise(resolve => { state.waiter = resolve; }); }, return() { stream.iterators.delete(state); if (state.waiter) state.waiter({ done: true }); return Promise.resolve({ done: true }); }, [Symbol.asyncIterator]() { return this; } };
  }
}
