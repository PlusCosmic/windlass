import { createHmac } from "node:crypto";
import type { ReviewComment } from "../../src/index.js";

export interface AuthorWebhookPayload {
  event: "review.changes_requested";
  deliveryId: string;
  repo: string;
  pullNumber: number;
  pullUrl: string;
  headSha: string;
  baseRef: string;
  threadId: string | null;
  round: number;
  maxRounds: number;
  review: {
    summary: string;
    comments: ReviewComment[];
  };
}

export interface AuthorWebhookOptions {
  url: string;
  secret: string | null;
  payload: AuthorWebhookPayload;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface AuthorWebhookResult {
  ok: boolean;
  status: number | null;
  detail: string;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Validates an admin-configured outbound webhook URL (`https://`, or loopback `http://` for local dev). */
export function isAllowedWebhookUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") return true;
    return parsed.protocol === "http:" && LOCAL_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Signs and dispatches an outbound webhook (e.g. to a T3 Code inbound webhook via T3 Connect)
 * so the authoring agent thread can address agent code review comments and push fixes.
 * Never throws; returns a status summary recorded on the review round.
 */
export async function dispatchAuthorWebhook(options: AuthorWebhookOptions): Promise<AuthorWebhookResult> {
  if (!isAllowedWebhookUrl(options.url)) {
    return { ok: false, status: null, detail: "refused: webhook URL must use https" };
  }
  const doFetch = options.fetch ?? fetch;
  const body = JSON.stringify(options.payload);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-windlass-event": options.payload.event,
    "x-windlass-delivery": options.payload.deliveryId,
  };
  if (options.secret) {
    const sig = createHmac("sha256", options.secret).update(body).digest("hex");
    headers["x-windlass-signature-256"] = `sha256=${sig}`;
  }

  try {
    const response = await doFetch(options.url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    });
    if (response.ok) return { ok: true, status: response.status, detail: `sent (${response.status})` };
    return { ok: false, status: response.status, detail: `failed (HTTP ${response.status})` };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, status: null, detail: `failed (${msg.slice(0, 120)})` };
  }
}
