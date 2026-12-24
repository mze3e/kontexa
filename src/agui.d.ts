import type { Boundary } from './evolve.js';
export type EventType = 'RUN_STARTED' | 'TEXT_MESSAGE_START' | 'TEXT_MESSAGE_CONTENT' | 'TEXT_MESSAGE_END' | 'TOOL_CALL_START' | 'TOOL_CALL_ARGS' | 'TOOL_CALL_END' | 'APPROVAL_REQUIRED' | 'RUN_SUSPENDED' | 'RUN_FINISHED' | 'RUN_ERROR';
export interface GovernanceReferences { decisionId: string; evidenceId: string; citations: string[]; evolveBoundary: Boundary }
export interface AGUIEvent { type: EventType; runId?: string; lineage?: import('./delegation.js').Lineage; decisionId?: string; evidenceId?: string; citations?: string[]; sourceCitations?: import('./kognos.js').SourceCitation[]; evolveBoundary?: Boundary; [key: string]: unknown }
export declare const EVENT_TYPES: readonly EventType[];
export declare function createEvent(type: EventType, fields?: Record<string, unknown>): AGUIEvent;
export declare class EventStream implements AsyncIterable<AGUIEvent> {
  closed: boolean;
  subscribe(listener: (event: AGUIEvent) => void): () => void;
  emit(event: AGUIEvent): void;
  close(): void;
  [Symbol.asyncIterator](): AsyncIterableIterator<AGUIEvent>;
}
