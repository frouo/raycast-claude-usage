import { Action, ActionPanel, Detail, Icon, LocalStorage, showToast, Toast } from "@raycast/api";
import { useEffect, useState } from "react";
import { copyFileSync, readFileSync, readdirSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

const OPENCODE_DIR = join(homedir(), ".local/share/opencode");
const AUTH_PATH = join(OPENCODE_DIR, "auth.json");

// --- OAuth constants (from opencode-anthropic-auth) ---
const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const TOKEN_EXPIRY_BUFFER_MS = 60_000; // refresh 60s before actual expiry

interface AuthEntry {
  type: string;
  access?: string;
  refresh?: string;
  expires?: number;
}

interface AuthFile {
  anthropic: AuthEntry;
  [key: string]: unknown;
}

function readAuthFile(path: string): AuthFile {
  return JSON.parse(readFileSync(path, "utf-8")) as AuthFile;
}

function writeAuthFile(path: string, data: AuthFile): void {
  writeFileSync(path, JSON.stringify(data, null, 2), "utf-8");
}

// Inflight refresh mutex — prevents concurrent refresh races
let refreshInFlight: Promise<string> | null = null;

async function refreshAccessToken(refreshToken: string): Promise<string> {
  const toast = await showToast({
    style: Toast.Style.Animated,
    title: "Refreshing token",
    message: "Calling Claude platform…",
  });

  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/plain, */*",
      "User-Agent": "axios/1.13.6",
    },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
    }),
  });

  const text = await response.text();
  console.log(`Token refresh response (${response.status}):`, text);

  if (!response.ok) {
    const msg = `Token refresh failed: HTTP ${response.status} — ${text.slice(0, 300)}`;
    toast.style = Toast.Style.Failure;
    toast.title = "Token refresh failed";
    toast.message = `HTTP ${response.status}`;
    throw new Error(msg);
  }

  const json = JSON.parse(text) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };

  const updatedEntry: AuthEntry = {
    type: "oauth",
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + json.expires_in * 1000,
  };

  // Write back to auth.json
  const current = readAuthFile(AUTH_PATH);
  current.anthropic = updatedEntry;
  writeAuthFile(AUTH_PATH, current);

  // Also update the matching auth-*.json backup file (matched by old refresh token)
  for (const f of listAuthFiles()) {
    try {
      const backup = readAuthFile(f.path);
      if (backup.anthropic?.refresh === refreshToken) {
        backup.anthropic = updatedEntry;
        writeAuthFile(f.path, backup);
      }
    } catch {
      // ignore unreadable backup files
    }
  }

  toast.style = Toast.Style.Success;
  toast.title = "Token refreshed";
  toast.message = undefined;

  return json.access_token;
}

async function getValidAccessToken(): Promise<string> {
  const data = readAuthFile(AUTH_PATH);
  const entry = data?.anthropic;
  if (!entry?.access) throw new Error("No anthropic.access token found in ~/.local/share/opencode/auth.json");

  const isExpired = entry.expires != null && entry.expires - TOKEN_EXPIRY_BUFFER_MS < Date.now();

  if (!isExpired) return entry.access;

  if (!entry.refresh) throw new Error("Access token expired and no refresh token available in auth.json");

  if (!refreshInFlight) {
    refreshInFlight = refreshAccessToken(entry.refresh).finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

// --- Auth file helpers ---

interface AuthFileEntry {
  name: string; // e.g. "gmail"
  path: string; // absolute path to auth-*.json
}

function listAuthFiles(): AuthFileEntry[] {
  try {
    return readdirSync(OPENCODE_DIR)
      .filter((f) => /^auth-.+\.json$/.test(f))
      .map((f) => ({
        name: f.replace(/^auth-/, "").replace(/\.json$/, ""),
        path: join(OPENCODE_DIR, f),
      })) as AuthFileEntry[];
  } catch {
    return [];
  }
}

function detectActiveAccount(): string | null {
  try {
    const activeContent = readFileSync(AUTH_PATH, "utf-8").trim();
    const match = listAuthFiles().find((f) => {
      try {
        return readFileSync(f.path, "utf-8").trim() === activeContent;
      } catch {
        return false;
      }
    });
    return match?.name ?? null;
  } catch {
    return null;
  }
}

interface Bucket {
  utilization: number; // 0–100
  resets_at: string; // ISO 8601
}

interface UsageResponse {
  five_hour: Bucket;
  seven_day: Bucket;
  seven_day_sonnet?: Bucket | null;
  seven_day_opus?: Bucket | null;
  extra_usage?: { is_enabled: boolean; monthly_limit: number | null };
}

// --- Rate-limit cache ---
const LAST_FETCHED_AT_KEY = "last-fetched-at";
const CACHED_USAGE_KEY = "cached-usage-data";
const RATE_LIMIT_MS = 60_000; // 1 minute

// --- 429 cache ---
const RATE_LIMITED_UNTIL_KEY = "rate-limited-until";
const DEFAULT_429_BACKOFF_MS = 60 * 60_000; // 1 hour

async function getRateLimitedUntil(): Promise<number | null> {
  const raw = await LocalStorage.getItem<string>(RATE_LIMITED_UNTIL_KEY);
  if (!raw) return null;
  const until = Number(raw);
  return isNaN(until) ? null : until;
}

async function setRateLimitedUntil(retryAfterSeconds?: number): Promise<number> {
  const backoffMs = retryAfterSeconds != null ? retryAfterSeconds * 1000 : DEFAULT_429_BACKOFF_MS;
  const until = Date.now() + backoffMs;
  await LocalStorage.setItem(RATE_LIMITED_UNTIL_KEY, String(until));
  return until;
}

async function clearRateLimitedUntil(): Promise<void> {
  await LocalStorage.removeItem(RATE_LIMITED_UNTIL_KEY);
}

async function getCachedUsage(): Promise<{ data: UsageResponse; fetchedAt: number } | null> {
  const [raw, tsRaw] = await Promise.all([
    LocalStorage.getItem<string>(CACHED_USAGE_KEY),
    LocalStorage.getItem<string>(LAST_FETCHED_AT_KEY),
  ]);
  if (!raw || !tsRaw) return null;
  const fetchedAt = Number(tsRaw);
  if (isNaN(fetchedAt)) return null;
  return { data: JSON.parse(raw) as UsageResponse, fetchedAt };
}

async function setCachedUsage(data: UsageResponse): Promise<number> {
  const now = Date.now();
  await Promise.all([
    LocalStorage.setItem(CACHED_USAGE_KEY, JSON.stringify(data)),
    LocalStorage.setItem(LAST_FETCHED_AT_KEY, String(now)),
  ]);
  return now;
}

async function clearCachedUsage(): Promise<void> {
  await Promise.all([LocalStorage.removeItem(CACHED_USAGE_KEY), LocalStorage.removeItem(LAST_FETCHED_AT_KEY)]);
}

// --- Usage ---
async function fetchUsage(): Promise<UsageResponse> {
  const doFetch = async (token: string) =>
    fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "Content-Type": "application/json",
      },
    });

  let token = await getValidAccessToken();

  const toast = await showToast({
    style: Toast.Style.Animated,
    title: "Fetching usage",
    message: "Calling Claude API…",
  });

  let res = await doFetch(token);

  // On 401, force a refresh (token may have expired between our check and the request)
  if (res.status === 401) {
    await res.body?.cancel();
    const data = readAuthFile(AUTH_PATH);
    const refresh = data?.anthropic?.refresh;
    if (!refresh) {
      toast.style = Toast.Style.Failure;
      toast.title = "Fetch failed";
      toast.message = "HTTP 401 — no refresh token";
      throw new Error("HTTP 401 — token expired and no refresh token available");
    }
    token = await refreshAccessToken(refresh);
    res = await doFetch(token);
  }

  const text = await res.text();
  console.log(`Claude Usage API response (${res.status}):`, text);

  if (res.status === 429) {
    const retryAfter = res.headers.get("Retry-After");
    const retryAfterSeconds = retryAfter != null ? Number(retryAfter) : undefined;
    const until = await setRateLimitedUntil(isNaN(retryAfterSeconds as number) ? undefined : retryAfterSeconds);
    const waitMin = Math.ceil((until - Date.now()) / 60_000);
    toast.style = Toast.Style.Failure;
    toast.title = "Fetch failed";
    toast.message = `HTTP 429 — retry in ~${waitMin}m`;
    throw new Error(
      `HTTP 429 — rate limited by the API. Retry in ~${waitMin}m.\n\`\`\`\n${text.slice(0, 600)}\n\`\`\``,
    );
  }

  if (!res.ok) {
    toast.style = Toast.Style.Failure;
    toast.title = "Fetch failed";
    toast.message = `HTTP ${res.status}`;
    throw new Error(`HTTP ${res.status}\n\`\`\`\n${text.slice(0, 600)}\n\`\`\``);
  }

  toast.style = Toast.Style.Success;
  toast.title = "Usage fetched";
  toast.message = undefined;

  const data = JSON.parse(text);
  return data;
}

function formatReset(isoDate: string): string {
  const ms = new Date(isoDate).getTime() - Date.now();
  if (ms <= 0) return "soon";
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function statusDot(pct: number): string {
  if (pct >= 80) return "🔴";
  if (pct >= 50) return "🟡";
  return "🟢";
}

function bar(pct: number, reset: string): string {
  const clamped = Math.min(100, Math.max(0, pct));
  const filled = Math.round(clamped / 2.5);
  return `${"█".repeat(filled)}${"░".repeat(40 - filled)}  ${Math.round(clamped)}% | resets in ${reset}`;
}

function section(title: string, bucket: Bucket): string {
  const pct = bucket.utilization;
  const dot = statusDot(pct);
  const reset = formatReset(bucket.resets_at);
  return [`## ${dot} ${title}`, "```", bar(pct, reset), "```"].join("\n");
}

function buildMarkdown(data: UsageResponse, accountName: string | null, fetchedAt: number): string {
  const parts: string[] = [`# Claude Usage (${accountName ?? "unknown"})`];

  parts.push(section("Current Session (5h)", data.five_hour));
  parts.push(section("Weekly — All Models", data.seven_day));

  if (data.seven_day_sonnet) {
    parts.push(section("Weekly — Sonnet", data.seven_day_sonnet));
  }

  if (data.seven_day_opus) {
    parts.push(section("Weekly — Opus", data.seven_day_opus));
  }

  const ageS = Math.round((Date.now() - fetchedAt) / 1000);
  const ageLabel = ageS < 5 ? "just now" : `${ageS}s ago`;
  parts.push(`\n*Last fetched: ${new Date(fetchedAt).toLocaleTimeString()} (${ageLabel})*`);

  return parts.join("\n\n");
}

// Module-level mutex: prevents concurrent load() calls from racing to the API
let loadInFlight: Promise<void> | null = null;

export default function Command() {
  const [md, setMd] = useState("Loading…");
  const [loading, setLoading] = useState(true);
  const [accountName, setAccountName] = useState<string | null>(null);
  const [authFiles, setAuthFiles] = useState<AuthFileEntry[]>([]);

  async function load(name?: string | null, force = false) {
    if (loadInFlight) {
      await loadInFlight;
      return;
    }
    let resolve!: () => void;
    loadInFlight = new Promise<void>((r) => (resolve = r));
    try {
      const resolvedName = name !== undefined ? name : detectActiveAccount();
      setAccountName(resolvedName);

      const cached = await getCachedUsage();
      const age = cached ? Date.now() - cached.fetchedAt : Infinity;

      if (!force && cached && age < RATE_LIMIT_MS) {
        setMd(buildMarkdown(cached.data, resolvedName, cached.fetchedAt));
        setLoading(false);
        return;
      }

      if (force && cached && age < RATE_LIMIT_MS) {
        const remaining = Math.ceil((RATE_LIMIT_MS - age) / 1000);
        showToast({ style: Toast.Style.Failure, title: "Rate limited", message: `Try again in ${remaining}s` });
        setMd(buildMarkdown(cached.data, resolvedName, cached.fetchedAt));
        setLoading(false);
        return;
      }

      // Check persisted 429 flag before hitting the network
      const rateLimitedUntil = await getRateLimitedUntil();
      if (rateLimitedUntil != null && Date.now() < rateLimitedUntil) {
        const waitMin = Math.ceil((rateLimitedUntil - Date.now()) / 60_000);
        showToast({
          style: Toast.Style.Failure,
          title: "Rate limited by API",
          message: `Retry in ~${waitMin}m`,
        });
        if (cached) {
          setMd(buildMarkdown(cached.data, resolvedName, cached.fetchedAt));
        } else {
          setMd(`# Rate Limited\n\nThe Claude API returned HTTP 429. Retry in ~${waitMin}m.`);
        }
        setLoading(false);
        return;
      }

      const data = await fetchUsage();
      await clearRateLimitedUntil();
      const fetchedAt = await setCachedUsage(data);
      setMd(buildMarkdown(data, resolvedName, fetchedAt));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMd(`# Error\n\n${msg}`);
      showToast({ style: Toast.Style.Failure, title: "Failed", message: msg.split("\n")[0] });
    } finally {
      setLoading(false);
      loadInFlight = null;
      resolve();
    }
  }

  async function switchAccount(file: AuthFileEntry) {
    try {
      copyFileSync(file.path, AUTH_PATH);
      await Promise.all([clearCachedUsage(), clearRateLimitedUntil()]);
      setLoading(true);
      await load(file.name, true);
      showToast({ style: Toast.Style.Success, title: `Switched to ${file.name}` });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast({ style: Toast.Style.Failure, title: "Switch failed", message: msg });
    }
  }

  useEffect(() => {
    setAuthFiles(listAuthFiles());
    load();
  }, []);

  return (
    <Detail
      markdown={md}
      isLoading={loading}
      actions={
        <ActionPanel>
          <Action
            title="Refresh"
            shortcut={{ modifiers: ["cmd"], key: "r" }}
            onAction={() => {
              setLoading(true);
              load(accountName, true);
            }}
          />
          {authFiles.length > 0 && (
            <ActionPanel.Submenu title="Switch Account" shortcut={{ modifiers: ["cmd"], key: "s" }}>
              {authFiles.map((f) => (
                <Action
                  key={f.name}
                  title={f.name}
                  icon={f.name === accountName ? Icon.CircleProgress100 : Icon.Circle}
                  onAction={() => switchAccount(f)}
                />
              ))}
            </ActionPanel.Submenu>
          )}
        </ActionPanel>
      }
    />
  );
}
