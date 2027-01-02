// Kontexa: open-source agent runtime that runs alone or governed by Kognita.
// Part of the Kognita ecosystem. Early alpha scaffold.

export const VERSION = "0.2.1";

export function describe() {
  return {
    name: "Kontexa",
    version: VERSION,
    status: "early alpha",
    summary:
      "Open-source agent runtime. Runs alone, or governed by Kognita, where every model and tool call goes through Kognita.",
    homepage: "https://github.com/mze3e/kontexa",
  };
}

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

export { MCP_PROTOCOL_VERSION, FIRM_BRAIN_TOOLS, DIRECT_BRAIN_TOOLS, KognosClient, registerKognosTools } from './kognos.js';

export * from './skills.js';
export * from './routines.js';
export * from './delegation.js';
export * from './proxy-tools.js';
