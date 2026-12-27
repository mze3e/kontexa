export const OUTCOME_PRECEDENCE = Object.freeze(['DENY', 'ESCALATE', 'HUMAN_APPROVAL', 'ALLOW']);
export const BOUNDARY_TIERS = Object.freeze({ ALLOW: 'Always do', HUMAN_APPROVAL: 'Ask first', DENY: 'Never do', ESCALATE: 'Escalate' });
export const AUTHORITY_LEVELS = Object.freeze({ Suggest: 'L2 Recommend', Draft: 'L3 Draft', 'Act with approval': 'L4 Act after approval', 'Act alone': 'L5 Bounded autonomy' });
export function normalizeOutcome(value) {
  if (typeof value !== 'string') throw new TypeError('Invalid Kognita outcome');
  const outcome = value.trim().toUpperCase();
  if (!OUTCOME_PRECEDENCE.includes(outcome)) throw new TypeError('Unknown Kognita outcome');
  return outcome;
}
export function strongestOutcome(values) {
  if (!Array.isArray(values) || values.length === 0) throw new TypeError('Outcomes are required');
  return values.map(normalizeOutcome).sort((a, b) => OUTCOME_PRECEDENCE.indexOf(a) - OUTCOME_PRECEDENCE.indexOf(b))[0];
}
// Kognita can state its outcome beside the governance block or inside it. The strictest one counts.
export function statedOutcomes(data) {
  return [data, data?.governance].flatMap(part => {
    if (part?.outcomes !== undefined && !Array.isArray(part.outcomes)) throw new TypeError('Invalid Kognita outcomes');
    return [...(part?.outcome === undefined ? [] : [part.outcome]), ...(part?.outcomes ?? [])];
  });
}
export function outcomeToBoundary(value) { return BOUNDARY_TIERS[normalizeOutcome(value)]; }
export function boundaryToOutcome(value) {
  const entry = Object.entries(BOUNDARY_TIERS).find(([, label]) => label === value);
  if (!entry) throw new TypeError('Unknown boundary tier');
  return entry[0];
}
export function authorityToAutonomy(value) {
  if (!Object.hasOwn(AUTHORITY_LEVELS, value)) throw new TypeError('Unknown authority level');
  return AUTHORITY_LEVELS[value];
}
export function autonomyToAuthority(value) {
  const entry = Object.entries(AUTHORITY_LEVELS).find(([, level]) => level === value);
  if (!entry) throw new TypeError('Unknown autonomy level');
  return entry[0];
}
export function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || typeof manifest.agentId !== 'string' || !manifest.agentId.trim() || typeof manifest.useCase !== 'string' || !manifest.useCase.trim() || !Number.isSafeInteger(manifest.stepCap) || manifest.stepCap < 1) throw new TypeError('Invalid agent manifest');
  authorityToAutonomy(manifest.authorityLevel);
  return manifest;
}
