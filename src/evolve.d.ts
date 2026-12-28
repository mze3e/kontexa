export type Outcome = 'DENY' | 'ESCALATE' | 'HUMAN_APPROVAL' | 'ALLOW';
export type Boundary = 'Always do' | 'Ask first' | 'Never do' | 'Escalate';
export type Authority = 'Suggest' | 'Draft' | 'Act with approval' | 'Act alone';
export type Autonomy = 'L2 Recommend' | 'L3 Draft' | 'L4 Act after approval' | 'L5 Bounded autonomy';
export interface AgentManifest { agentId: string; useCase: string; authorityLevel: Authority; stepCap: number }
export declare const OUTCOME_PRECEDENCE: readonly Outcome[];
export declare const BOUNDARY_TIERS: Readonly<Record<Outcome, Boundary>>;
export declare const AUTHORITY_LEVELS: Readonly<Record<Authority, Autonomy>>;
export declare function normalizeOutcome(value: string): Outcome;
export declare function strongestOutcome(values: string[]): Outcome;
export declare function statedOutcomes(data: unknown): unknown[];
export declare function outcomeToBoundary(value: string): Boundary;
export declare function boundaryToOutcome(value: Boundary): Outcome;
export declare function authorityToAutonomy(value: Authority): Autonomy;
export declare function autonomyToAuthority(value: Autonomy): Authority;
export declare function validateManifest(manifest: AgentManifest): AgentManifest;
