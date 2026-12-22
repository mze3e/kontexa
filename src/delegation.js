import { GovernedRuntime } from './runtime.js';
import { GovernedToolDispatcher } from './dispatcher.js';
import { randomUUID } from 'node:crypto';
import { relative, isAbsolute } from 'node:path';
import { createEnvironmentProfile } from './sandbox.js';
import { decide, freeze, required, scrub, subset } from './step5-common.js';
export class DelegationRunner {
  constructor({ dispatcher, runtime, maxDelegationDepth = 2, hardStepCeiling = 100 }) { if (!(dispatcher instanceof GovernedToolDispatcher) || !(runtime instanceof GovernedRuntime) || !Number.isSafeInteger(maxDelegationDepth) || maxDelegationDepth < 1 || !Number.isSafeInteger(hardStepCeiling) || hardStepCeiling < 1) throw new TypeError('Invalid delegation configuration'); Object.assign(this, { dispatcher, runtime, maxDelegationDepth, hardStepCeiling }); }
  async delegate({ parent, child, workloadToken, tokenExpiresAt }) {
    parent = freeze(structuredClone(parent)); child = freeze(structuredClone(child));
    for (const key of ['runId','sessionId','agentId','purpose','subject','profileHash','decisionId','evidenceId']) required(parent?.[key], `parent ${key}`);
    required(child?.agentId, 'child agentId');
    for (const key of ['allowedTools','scopes','entitlements','permissions']) subset(child[key], parent[key], key);
    if (child.purpose !== parent.purpose || child.subject !== parent.subject) throw new Error('Child identity or purpose exceeds parent authority');
    const parentProfile = validateProfile(parent.sandboxProfile, parent.profileHash);
    const childProfile = validateProfile(child.sandboxProfile, child.profileHash);
    assertNarrower(parentProfile, childProfile);
    const depth = parent.delegationDepth ?? 0; if (!Number.isSafeInteger(depth) || depth < 0 || depth + 1 > this.maxDelegationDepth) throw new Error('Delegation depth exceeded');
    if (!Number.isSafeInteger(parent.remainingSteps) || !Number.isSafeInteger(child.maxSteps) || child.maxSteps < 1 || child.maxSteps > parent.remainingSteps || child.maxSteps > this.hardStepCeiling) throw new Error('Child step cap exceeded');
    const runId = randomUUID(); const lineage = freeze({ parentRunId: parent.runId, parentSessionId: parent.sessionId, parentAgentId: parent.agentId, parentDecisionId: parent.decisionId, parentEvidenceId: parent.evidenceId, delegationDepth: depth + 1, rootRunId: parent.rootRunId ?? parent.runId });
    const context = { runId: parent.runId, sessionId: parent.sessionId, agentId: parent.agentId, purpose: parent.purpose, subject: parent.subject, workloadToken, tokenExpiresAt, lineage };
    const { sandboxProfile: _sandboxProfile, ...decisionChild } = child;
    const refs = await decide(this.dispatcher, 'agent.delegate', { child: { ...decisionChild, runId }, lineage }, context);
    if (refs.outcome !== 'ALLOW') return { status: refs.outcome === 'HUMAN_APPROVAL' ? 'suspended' : 'blocked', ...refs, lineage };
    let result;
    {
      const source = this.runtime;
      const restricted = new GovernedToolDispatcher({ proxyUrl: source.dispatcher.url, timeoutMs: source.dispatcher.timeoutMs });
      for (const name of child.allowedTools) {
        const entry = source.dispatcher.handlers.get(name);
        if (!entry || entry.profileHash !== child.profileHash) throw new Error('Child tool sandbox profile mismatch');
        restricted.register(name, entry.handler, entry.profileHash, entry.validate);
      }
      const runtime = new GovernedRuntime({ manifest: { ...source.manifest, agentId: child.agentId, stepCap: Math.min(source.manifest.stepCap, child.maxSteps) }, gateway: source.gateway, dispatcher: restricted, events: source.events, skillRegistry: source.skillRegistry });
      result = await runtime.run({ ...child, runId, sessionId: randomUUID(), workloadToken, lineage, allowedTools: child.allowedTools, maxSteps: child.maxSteps, profileHash: childProfile.profileHash });
    }
    return scrub({ status: 'delegated', runId, lineage, ...refs, result }, workloadToken);
  }
}

function validateProfile(input, hash) {
  if (!input || typeof input !== 'object') throw new TypeError('Sandbox profile required');
  const keys = ['name', 'workspaceRoot', 'readOnly', 'allowedHosts', 'allowedSchemes', 'allowPrivateNetwork', 'allowedCommands', 'allowedEnv', 'allowedSecretEnv', 'unsafeUnisolatedShell', 'timeoutMs', 'maxOutputBytes', 'maxFileBytes', 'maxRedirects', 'profileHash'];
  if (Object.keys(input).some(key => !keys.includes(key))) throw new TypeError('Unknown sandbox profile field');
  const profile = createEnvironmentProfile(input);
  if (hash !== profile.profileHash || (input.profileHash !== undefined && input.profileHash !== hash)) throw new Error('Sandbox profile hash mismatch');
  return profile;
}
function assertNarrower(parent, child) {
  const path = relative(parent.workspaceRoot, child.workspaceRoot);
  if (path === '..' || path.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(path)) throw new Error('Sandbox workspace exceeds parent');
  for (const key of ['allowedHosts', 'allowedSchemes', 'allowedCommands', 'allowedEnv', 'allowedSecretEnv']) subset(child[key], parent[key], key);
  for (const key of ['timeoutMs', 'maxOutputBytes', 'maxFileBytes', 'maxRedirects']) if (child[key] > parent[key]) throw new Error(`Sandbox ${key} exceeds parent`);
  if (parent.readOnly && !child.readOnly || !parent.allowPrivateNetwork && child.allowPrivateNetwork || !parent.unsafeUnisolatedShell && child.unsafeUnisolatedShell) throw new Error('Sandbox permissions exceed parent');
}
