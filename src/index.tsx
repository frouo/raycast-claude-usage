import { Action, ActionPanel, Detail, Icon, LocalStorage, showToast, Toast } from "@raycast/api";
import { useEffect, useState } from "react";
import { copyFileSync, readFileSync, readdirSync } from "fs";
import { homedir } from "os";
import { join } from "path";

const OPENCODE_DIR = join(homedir(), ".local/share/opencode");
const AUTH_PATH = join(OPENCODE_DIR, "auth.json");

function readAccessToken(): string {
  const data = JSON.parse(readFileSync(AUTH_PATH, "utf-8"));
  const token = data?.anthropic?.access;
  if (!token) throw new Error("No anthropic.access token found in ~/.local/share/opencode/auth.json");
  return token;
}

// --- Auth file helpers ---

interface AuthFile {
  name: string; // e.g. "gmail"
  path: string; // absolute path to auth-*.json
}

function listAuthFiles(): AuthFile[] {
  try {
    return readdirSync(OPENCODE_DIR)
      .filter((f) => /^auth-.+\.json$/.test(f))
      .map((f) => ({
        name: f.replace(/^auth-/, "").replace(/\.json$/, ""),
        path: join(OPENCODE_DIR, f),
      }));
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
async function fetchUsage(token: string): Promise<UsageResponse> {
  const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
    headers: {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "Content-Type": "application/json",
    },
  });

  const text = await res.text();
  console.log(`Claude Usage API response (${res.status}):`, text);

  if (res.status === 429) {
    const retryAfter = res.headers.get("Retry-After");
    const retryAfterSeconds = retryAfter != null ? Number(retryAfter) : undefined;
    const until = await setRateLimitedUntil(isNaN(retryAfterSeconds as number) ? undefined : retryAfterSeconds);
    const waitMin = Math.ceil((until - Date.now()) / 60_000);
    throw new Error(
      `HTTP 429 — rate limited by the API. Retry in ~${waitMin}m.\n\`\`\`\n${text.slice(0, 600)}\n\`\`\``,
    );
  }

  if (!res.ok) throw new Error(`HTTP ${res.status}\n\`\`\`\n${text.slice(0, 600)}\n\`\`\``);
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
  const [authFiles, setAuthFiles] = useState<AuthFile[]>([]);

  async function load(name?: string | null, force = false) {
    if (loadInFlight) {
      await loadInFlight;
      return;
    }
    let resolve!: () => void;
    loadInFlight = new Promise<void>((r) => (resolve = r));
    try {
      const token = readAccessToken();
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

      const data = await fetchUsage(token);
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

  async function switchAccount(file: AuthFile) {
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
