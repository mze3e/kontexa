#!/usr/bin/env node
import { VERSION, describe, KognitaGatewayClient, LocalModelClient } from '../src/index.js';
import { checkCredentials, checkIsolation } from '../src/connected-preflight.js';
const args = process.argv.slice(2);
if (args[0] === '--version' || args[0] === '-v') console.log(`kontexa ${VERSION}`);
else if (args[0] === 'info') for (const [key, value] of Object.entries(describe())) console.log(`${key}: ${value}`);
else if (!args[0] || args[0] === '--help' || args[0] === '-h') console.log('Usage: kontexa [--version | info | doctor [--isolated] [--gateway <url> | --model <url> [--key-env <name>]]]');
else if (args[0] === 'doctor') {
  const isolated = args[1] === '--isolated';
  if (isolated) args.splice(1, 1);
  const local = !isolated && args[1] === '--model' && args[2] && (args.length === 3 || (args.length === 5 && args[3] === '--key-env' && args[4]));
  if (args.length > 1 && !local && (args.length !== 3 || args[1] !== '--gateway')) { console.error('Invalid doctor arguments'); process.exitCode = 2; }
  else {
    const nodeOk = Number(process.versions.node.split('.')[0]) >= 18;
    console.log(`Node >=18: ${nodeOk ? 'PASS' : 'FAIL'}`);
    // A configured Kognita always wins. There is no quiet move to a direct connection.
    if (local && process.env.KOGNITA_GATEWAY_URL) { console.error('KOGNITA_GATEWAY_URL is set, so model calls must go through Kognita'); process.exitCode = 1; }
    else if (local) {
      try { await new LocalModelClient({ baseUrl: args[2], apiKeyEnv: args[4], timeoutMs: 3000 }).health(); console.log('Model endpoint: PASS (local mode, not governed)'); }
      catch (error) { console.error(`Model endpoint: FAIL (${error.message})`); process.exitCode = 1; }
    } else try {
      checkCredentials();
      if (isolated) checkIsolation(args[2] ?? process.env.KOGNITA_GATEWAY_URL);
      await new KognitaGatewayClient({ gatewayUrl: args[2] ?? process.env.KOGNITA_GATEWAY_URL, timeoutMs: 3000 }).health(); console.log('Kognita gateway: PASS'); }
    catch (error) { console.error('Kognita gateway: FAIL', /credentials|loopback|Network isolation/.test(error.message) ? error.message : '(unconfigured or unreachable)'); process.exitCode = 1; }
    if (!nodeOk) process.exitCode = 1;
  }
} else { console.error(`kontexa: unknown command '${args[0]}'`); process.exitCode = 2; }
