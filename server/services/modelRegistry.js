// Which LLMs are connected right now, and what each one is good at.
// Pure and synchronous: it reads the settings object only (no network, no database), so it is easy to test.

/** 0-5 scores. `tools` = can run the agent's MCP tools, `vision` = understands images. */
export const PROFILES = {
  claude:        { label: 'Claude (API)',   reasoning: 5, code: 5, vision: 4, tools: true,  speed: 3, cost: 'premium', defaultModel: 'claude-3-7-sonnet-20250219' },
  'claude-cli':  { label: 'Claude Code CLI', reasoning: 5, code: 5, vision: 3, tools: true,  speed: 3, cost: 'sub',     defaultModel: '' },
  openai:        { label: 'OpenAI (API)',   reasoning: 4, code: 4, vision: 4, tools: true,  speed: 4, cost: 'premium', defaultModel: 'gpt-4o-mini' },
  'codex-cli':   { label: 'Codex CLI',      reasoning: 4, code: 5, vision: 0, tools: true,  speed: 3, cost: 'sub',     defaultModel: '' },
  gemini:        { label: 'Gemini (API)',   reasoning: 4, code: 4, vision: 5, tools: true,  speed: 5, cost: 'cheap',   defaultModel: 'gemini-2.0-flash' },
  antigravity:   { label: 'Antigravity',    reasoning: 4, code: 4, vision: 3, tools: true,  speed: 3, cost: 'free',    defaultModel: 'flash' },
  xai:           { label: 'xAI Grok',       reasoning: 3, code: 3, vision: 2, tools: true,  speed: 4, cost: 'cheap',   defaultModel: 'grok-2-latest' },
  openrouter:    { label: 'OpenRouter',     reasoning: 3, code: 3, vision: 3, tools: true,  speed: 3, cost: 'cheap',   defaultModel: 'google/gemini-2.0-flash-001' },
  cursor:        { label: 'Cursor Agent CLI', reasoning: 3, code: 4, vision: 0, tools: false, speed: 3, cost: 'sub',   defaultModel: '' },
  ollama:        { label: 'Ollama (local)', reasoning: 2, code: 2, vision: 0, tools: false, speed: 3, cost: 'local',   defaultModel: 'deepseek-r1:latest', local: true },
  custom:        { label: 'Custom endpoint', reasoning: 2, code: 2, vision: 0, tools: true,  speed: 3, cost: 'local',   defaultModel: 'local-model', local: true }
};

const has = (v, min = 5) => typeof v === 'string' && v.trim().length >= min;
const enginesOff = (s, id) => ['paused', 'disconnected'].includes(s[`engine_status_${id}`]);
// settings are stored as strings; accept real booleans too
const isOn = (v) => v === true || v === 'true' || v === '1' || v === 'on';

/**
 * Can this provider be used right now?
 * Cloud APIs need a key. CLIs, Antigravity, Ollama and custom endpoints have no key to look at, so they count
 * only when the user marked them `engine_status_<id> = connected` (or listed them in `router_providers`).
 */
export function isAvailable(id, settings = {}) {
  if (!PROFILES[id] || enginesOff(settings, id)) return false;
  const listed = String(settings.router_providers || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (listed.length) return listed.includes(id);
  switch (id) {
    case 'claude': return has(settings.anthropic_api_key);
    case 'openai': return has(settings.openai_api_key);
    case 'gemini': return has(settings.gemini_api_key, 15);
    case 'xai': return has(settings.xai_api_key);
    case 'openrouter': return has(settings.openrouter_api_key);
    case 'antigravity': return settings.engine_status_antigravity !== 'disconnected';
    case 'custom': return has(settings.custom_base_url, 8);
    default: return settings[`engine_status_${id}`] === 'connected' || settings.active_provider === id;
  }
}

export function modelFor(id, settings = {}) {
  const key = { claude: 'claude_model', openai: 'openai_model', gemini: 'gemini_model', antigravity: 'antigravity_model', xai: 'xai_model', openrouter: 'openrouter_model', ollama: 'ollama_model', custom: 'custom_model' }[id];
  return (key && settings[key]) || PROFILES[id]?.defaultModel || '';
}

/** Every provider that is connected, with its profile and the model it would use. */
export function listConnected(settings = {}) {
  return Object.keys(PROFILES)
    .filter((id) => isAvailable(id, settings))
    .map((id) => ({ id, model: modelFor(id, settings), ...PROFILES[id] }));
}

export { isOn };
