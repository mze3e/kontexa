// Kontexa: open-source governed agent runtime built on Kognita.
// Part of the Kognita ecosystem. Early alpha scaffold.

export const VERSION = "0.1.0";

export function describe() {
  return {
    name: "Kontexa",
    version: VERSION,
    status: "early alpha",
    summary:
      "Open-source governed agent runtime built on Kognita. Every model call through kognita serve, every tool call through Kognita's MCP proxy.",
    homepage: "https://github.com/mze3e/kontexa",
  };
}

export * from './evolve.js';
export * from './agui.js';
export * from './gateway.js';
export * from './dispatcher.js';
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
