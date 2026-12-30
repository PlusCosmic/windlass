import type { DecisionRecord } from "../../src/index.js";

const DISCORD_HOSTS = new Set(["discord.com", "discordapp.com", "canary.discord.com", "ptb.discord.com"]);
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DISCORD_WEBHOOK_PATH = /^\/api(?:\/v\d+)?\/webhooks\/\d+\/[A-Za-z0-9._-]+$/;

const AMBER = 0xd97706;
const MAX_TITLE_LENGTH = 240;
const MAX_REASONS = 6;
const MAX_FIELD_LENGTH = 1000;

export interface DiscordEscalationOptions {
  url: string;
  repo: string;
  pullNumber: number;
  title: string;
  author: string;
  pullUrl: string;
  editorUrl?: string | null;
  decision: DecisionRecord;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface DiscordNotificationResult {
  ok: boolean;
  status: number | null;
  detail: string;
}

/**
 * Validates an admin-configured Discord webhook URL (`https://discord.com/api/webhooks/<id>/<token>`,
 * including canary/ptb/discordapp hosts, or loopback `http://` for local dev and tests).
 */
export function isAllowedDiscordWebhookUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") {
      return DISCORD_HOSTS.has(parsed.hostname) && DISCORD_WEBHOOK_PATH.test(parsed.pathname);
    }
    return parsed.protocol === "http:" && LOCAL_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Posts a Discord embed when a PR is escalated for human review.
 * Disables all mention parsing (`allowed_mentions: { parse: [] }`) so PR titles,
 * authors, and reasons can never ping `@everyone`, `@here`, users, or roles.
 * Never throws; returns a status summary for logging.
 */
export async function notifyDiscordEscalation(options: DiscordEscalationOptions): Promise<DiscordNotificationResult> {
  if (!isAllowedDiscordWebhookUrl(options.url)) {
    return { ok: false, status: null, detail: "refused: invalid Discord webhook URL" };
  }

  const doFetch = options.fetch ?? fetch;
  const { decision } = options;
  const category = decision.intent ? `\`${sanitizeInline(decision.intent.category)}\`` : "No valid `windlass` block";
  const head = `\`${decision.headSha.slice(0, 7)}\``;
  const reasons = formatReasons(decision.reasons);

  const fields = [
    { name: "Category", value: category, inline: true },
    { name: "Author", value: sanitizeInline(options.author) || "unknown", inline: true },
    { name: "Head", value: head, inline: true },
    ...(reasons ? [{ name: "Reasons", value: reasons, inline: false }] : []),
  ];

  const embed: Record<string, unknown> = {
    author: { name: `${options.repo}#${options.pullNumber}` },
    title: truncate(sanitizeInline(options.title) || `Pull request #${options.pullNumber}`, MAX_TITLE_LENGTH),
    url: options.pullUrl,
    color: AMBER,
    fields,
    footer: { text: "Windlass · Escalated for human review" },
    timestamp: decision.decidedAt,
  };
  if (options.editorUrl) {
    embed.description = `[Inspect in Windlass](${options.editorUrl})`;
  }

  const body = JSON.stringify({
    allowed_mentions: { parse: [] },
    embeds: [embed],
  });

  try {
    const response = await doFetch(options.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    if (response.ok) return { ok: true, status: response.status, detail: `sent (${response.status})` };
    return { ok: false, status: response.status, detail: `failed (HTTP ${response.status})` };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, status: null, detail: `failed (${msg.slice(0, 120)})` };
  }
}

function formatReasons(reasons: readonly string[]): string {
  if (reasons.length === 0) return "";
  const lines = reasons.slice(0, MAX_REASONS).map((r) => `• ${sanitizeInline(r)}`);
  if (reasons.length > MAX_REASONS) lines.push(`• …and ${reasons.length - MAX_REASONS} more`);
  return truncate(lines.join("\n"), MAX_FIELD_LENGTH);
}

function sanitizeInline(value: string): string {
  return value
    .replace(/\s*[\r\n]+\s*/g, " ")
    .replace(/@/g, "@\u200b")
    .trim();
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
