import { LocalStorage } from "@raycast/api";
import { execFile } from "child_process";
import { homedir } from "os";
import { join } from "path";
import { promisify } from "util";

// Raycast doesn't inherit the shell PATH
export const OPENCODE_BIN = join(homedir(), ".opencode/bin/opencode");

// --- OpenCode accounts ---
// OpenCode owns the tokens and renews them: never refresh them here, it could invalidate OpenCode's login.

export interface Account {
  id: string;
  label: string;
  active: boolean;
  value: { type: string; access?: string; expires?: number };
}

export const run = promisify(execFile);

export async function listAccounts(): Promise<Account[]> {
  const { stdout } = await run(OPENCODE_BIN, ["auth", "export", "anthropic"]);
  try {
    return (JSON.parse(stdout) as Account[]).filter((a) => a.value.type === "oauth");
  } catch {
    // the parse error would quote the output, which contains secrets
    throw new Error("Unexpected output from `opencode auth export`");
  }
}

export async function renameAccount(accountId: string, label: string): Promise<void> {
  // `opencode auth` has no rename subcommand
  await run(OPENCODE_BIN, [
    "api",
    "credential.update",
    "--param",
    `credentialID=${accountId}`,
    "--data",
    JSON.stringify({ label }),
  ]);
}

export interface Bucket {
  utilization: number; // 0–100
  resets_at: string; // ISO 8601
}

export interface UsageResponse {
  five_hour: Bucket;
  seven_day: Bucket;
  seven_day_sonnet?: Bucket | null;
  seven_day_opus?: Bucket | null;
  extra_usage?: { is_enabled: boolean; monthly_limit: number | null };
}

// --- Rate-limit cache ---
const LAST_FETCHED_AT_KEY = "last-fetched-at";
const CACHED_USAGE_KEY = "cached-usage-data";
export const RATE_LIMIT_MS = 60_000; // 1 minute

// --- 429 cache ---
const RATE_LIMITED_UNTIL_KEY = "rate-limited-until";
const DEFAULT_429_BACKOFF_MS = 60 * 60_000; // 1 hour

export async function getRateLimitedUntil(accountId: string): Promise<number | null> {
  const raw = await LocalStorage.getItem<string>(`${RATE_LIMITED_UNTIL_KEY}:${accountId}`);
  if (!raw) return null;
  const until = Number(raw);
  return isNaN(until) ? null : until;
}

async function setRateLimitedUntil(accountId: string, retryAfterSeconds?: number): Promise<number> {
  const backoffMs = retryAfterSeconds != null ? retryAfterSeconds * 1000 : DEFAULT_429_BACKOFF_MS;
  const until = Date.now() + backoffMs;
  await LocalStorage.setItem(`${RATE_LIMITED_UNTIL_KEY}:${accountId}`, String(until));
  return until;
}

export async function clearRateLimitedUntil(accountId: string): Promise<void> {
  await LocalStorage.removeItem(`${RATE_LIMITED_UNTIL_KEY}:${accountId}`);
}

export async function getCachedUsage(accountId: string): Promise<{ data: UsageResponse; fetchedAt: number } | null> {
  const [raw, tsRaw] = await Promise.all([
    LocalStorage.getItem<string>(`${CACHED_USAGE_KEY}:${accountId}`),
    LocalStorage.getItem<string>(`${LAST_FETCHED_AT_KEY}:${accountId}`),
  ]);
  if (!raw || !tsRaw) return null;
  const fetchedAt = Number(tsRaw);
  if (isNaN(fetchedAt)) return null;
  return { data: JSON.parse(raw) as UsageResponse, fetchedAt };
}

export async function setCachedUsage(accountId: string, data: UsageResponse): Promise<number> {
  const now = Date.now();
  await Promise.all([
    LocalStorage.setItem(`${CACHED_USAGE_KEY}:${accountId}`, JSON.stringify(data)),
    LocalStorage.setItem(`${LAST_FETCHED_AT_KEY}:${accountId}`, String(now)),
  ]);
  return now;
}

// --- Usage ---
export async function fetchUsage(account: Account): Promise<UsageResponse> {
  const { access, expires } = account.value;
  const expiredMessage = "Token expired. Send a message to Claude in OpenCode to renew it, then refresh.";
  if (!access || (expires != null && expires < Date.now())) throw new Error(expiredMessage);

  const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
    headers: {
      Authorization: `Bearer ${access}`,
      "anthropic-beta": "oauth-2025-04-20",
      "Content-Type": "application/json",
    },
  });

  if (res.status === 401) {
    await res.body?.cancel();
    throw new Error(expiredMessage);
  }

  const text = await res.text();
  console.log(`Claude Usage API response (${res.status}):`, text);

  if (res.status === 429) {
    const retryAfter = res.headers.get("Retry-After");
    const retryAfterSeconds = retryAfter != null ? Number(retryAfter) : undefined;
    const until = await setRateLimitedUntil(
      account.id,
      isNaN(retryAfterSeconds as number) ? undefined : retryAfterSeconds,
    );
    const waitMin = Math.ceil((until - Date.now()) / 60_000);
    throw new Error(
      `HTTP 429 — rate limited by the API. Retry in ~${waitMin}m.\n\`\`\`\n${text.slice(0, 600)}\n\`\`\``,
    );
  }

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}\n\`\`\`\n${text.slice(0, 600)}\n\`\`\``);
  }

  const data = JSON.parse(text);
  return data;
}

export function formatReset(isoDate: string): string {
  const ms = new Date(isoDate).getTime() - Date.now();
  if (ms <= 0) return "soon";
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}
