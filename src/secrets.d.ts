import type { RunContext } from './gateway.js';
export type SecretRef = `secret://${string}`;
export interface SecretResolver { resolve(ref: SecretRef, context: RunContext & { toolName?: string; destination?: string }): string | undefined | Promise<string | undefined> }
export declare function isSecretRef(value: unknown): value is SecretRef;
export declare function resolveSecret(ref: SecretRef, resolver: SecretResolver | undefined, context: RunContext): Promise<string>;
export declare function scrubSecrets<T>(value: T, secrets: readonly string[], options?: { nested?: boolean }): T;
