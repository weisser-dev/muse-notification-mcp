// Plan utilisation for messages and status. Source: a Good Habits server (https://github.com/weisser-dev/good-habits-mcp),
// which already collects the Claude Code and Codex limits. Only percentages and token counts are passed on.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const readJson = (file) => {
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  } catch {
    return null;
  }
};

/** Whether the agent CLIs run on a subscription (no per-call cost) or could bill an API key. */
export function billing({ env = process.env, home = homedir() } = {}) {
  const claude = readJson(join(home, '.claude', '.credentials.json'))?.claudeAiOauth;
  const extra = readJson(join(home, '.claude.json'))?.oauthAccount?.hasExtraUsageEnabled;
  const codex = readJson(join(home, '.codex', 'auth.json'));
  const result = {
    claude: env.ANTHROPIC_API_KEY ? 'api-key' : claude ? 'subscription' : 'unknown',
    codex: env.OPENAI_API_KEY || codex?.OPENAI_API_KEY ? 'api-key' : codex?.auth_mode === 'chatgpt' ? 'subscription' : 'unknown',
  };
  const free = result.claude === 'subscription' && result.codex === 'subscription' && extra === false;
  return { ...result, extra_usage_enabled: extra ?? null, extra_cost_cents: free ? 0 : null };
}

const label = (minutes) => (minutes === 300 ? '5h' : minutes === 10_080 ? '7d' : `${minutes}m`);

export function summarize(status, costs) {
  const usage = { as_of: new Date().toISOString(), ...(costs ? { billing: costs } : {}) };
  for (const sub of status?.subscriptions ?? []) {
    const key = sub.subscription.startsWith('claude') ? 'claude' : sub.subscription.startsWith('codex') ? 'codex' : sub.subscription;
    usage[key] = {
      ...Object.fromEntries((sub.realUsage?.windows ?? []).map((w) => [label(w.minutes), w.usedPercent])),
      quest_tokens: sub.available,
      reported_at: sub.realUsage?.reportedAt ?? null,
    };
  }
  const part = (name, u) => u && `${name} ${['5h', '7d'].map((w) => `${w} ${u[w] ?? '?'}%`).join(' ')}, quest ${u.quest_tokens}`;
  const cost = costs && (costs.extra_cost_cents === 0 ? 'extra cost 0 ct' : 'extra cost: check billing');
  usage.line = [part('Claude', usage.claude), part('Codex', usage.codex), cost].filter(Boolean).join(' | ');
  return usage;
}

export async function fetchUsage(remoteFile, { fetchImpl = fetch } = {}) {
  const remote = readJson(remoteFile);
  if (!remote?.url || !remote.key) return null;
  const response = await fetchImpl(`${remote.url}/api/status`, {
    headers: { authorization: `Bearer ${remote.key}` }, redirect: 'error', signal: AbortSignal.timeout(4000),
  });
  return response.ok ? summarize(await response.json(), billing()) : null;
}
