export declare const VERSION: "0.2.1";

export interface KontexaDescription {
  name: string;
  version: string;
  status: string;
  summary: string;
  homepage: string;
}

export declare function describe(): KontexaDescription;

export * from './evolve.js';
export * from './agui.js';
export * from './gateway.js';
export * from './dispatcher.js';
export * from './local.js';
export * from './runtime.js';

export * from './checkpoints.js';
export * from './approvals.js';
export * from './sandbox.js';
export * from './secrets.js';
export * from './tools.js';

export * from './kognos.js';

export * from './skills.js';
export * from './routines.js';
export * from './delegation.js';
export * from './proxy-tools.js';
