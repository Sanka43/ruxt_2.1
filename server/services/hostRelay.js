import { randomBytes, timingSafeEqual } from 'crypto';

// When the AI host (Antigravity, Claude CLI) launches an agent's MCP server itself, RuXt's own approval
// prompt is not in the call path. A built-in server therefore asks RuXt before each tool call, over this
// loopback relay. The token exists only in this process and in the env of servers RuXt configured.

const token = randomBytes(24).toString('hex');

export function relayEnv(agentSlug) {
  const port = process.env.PORT || 1234;
  return {
    RUXT_APPROVAL_URL: `http://127.0.0.1:${port}/api/tool-approvals/relay`,
    RUXT_REGISTER_URL: `http://127.0.0.1:${port}/api/browser-live/register`,
    RUXT_HOST_TOKEN: token,
    RUXT_AGENT_SLUG: agentSlug
  };
}

export function isRelayToken(candidate) {
  const a = Buffer.from(String(candidate || ''));
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
