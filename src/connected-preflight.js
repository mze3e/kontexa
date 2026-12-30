// Check host state without sending packets to providers or inspecting key values.
import { networkInterfaces } from 'node:os';
import { readdirSync } from 'node:fs';

export function checkCredentials() {
  const forbidden = /^(?:KOGNITA_MCP_.+|HF_TOKEN|HUGGING_FACE_HUB_TOKEN|AZURE_OPENAI_KEY|AWS_SESSION_TOKEN|PERPLEXITY_API_KEY|VERTEX_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|AZURE_OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|AWS_SECRET_ACCESS_KEY|GOOGLE_APPLICATION_CREDENTIALS|MISTRAL_API_KEY|COHERE_API_KEY|GROQ_API_KEY|TOGETHER_API_KEY|DEEPSEEK_API_KEY|OPENROUTER_API_KEY|XAI_API_KEY)$/i;
  if (Object.keys(process.env).some(name => forbidden.test(name) && process.env[name]))
    throw new Error('Remove provider and tool-host credentials from the agent process');
}

export function checkIsolation(...endpoints) {
  checkCredentials();
  for (const endpoint of endpoints) {
    const url = new URL(endpoint);
    if (!['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password ||
        !['http:', 'https:'].includes(url.protocol)) throw new Error('An isolated loopback relay is required');
  }
  if (process.platform !== 'linux') throw new Error('Network isolation cannot be checked on this platform');
  const names = readdirSync('/sys/class/net');
  const interfaces = Object.values(networkInterfaces()).flat();
  if (names.length !== 1 || names[0] !== 'lo' || !interfaces.length ||
      !interfaces.every(item => item.internal && ['127.0.0.1', '::1'].includes(item.address)))
    throw new Error('Agent requires a loopback-only network namespace');
}
