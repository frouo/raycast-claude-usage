import {
  Action,
  ActionPanel,
  Detail,
  Form,
  Icon,
  launchCommand,
  LaunchType,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import { useEffect, useState } from "react";
import {
  Account,
  Bucket,
  clearRateLimitedUntil,
  fetchUsage,
  formatReset,
  getCachedUsage,
  getRateLimitedUntil,
  listAccounts,
  OPENCODE_BIN,
  RATE_LIMIT_MS,
  renameAccount,
  run,
  setCachedUsage,
  UsageResponse,
} from "./usage";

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

async function refreshMenuBar() {
  try {
    await launchCommand({ name: "menubar", type: LaunchType.Background });
  } catch {
    // the menu bar command is disabled
  }
}

function RenameForm({ account, onRenamed }: { account: Account; onRenamed: (label: string) => Promise<void> }) {
  const { pop } = useNavigation();
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  async function submit(values: { label: string }) {
    if (submitting) return;
    const label = values.label.trim();
    if (!label) {
      setError("Enter a name");
      return;
    }
    setSubmitting(true);
    try {
      await renameAccount(account.id, label);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast({ style: Toast.Style.Failure, title: "Rename failed", message: msg });
      setSubmitting(false);
      return;
    }
    pop();
    await onRenamed(label);
  }

  return (
    <Form
      navigationTitle="Rename Account"
      isLoading={submitting}
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Rename" onSubmit={submit} />
        </ActionPanel>
      }
    >
      <Form.TextField
        id="label"
        title="Name"
        defaultValue={account.label}
        error={error}
        onChange={() => setError(undefined)}
      />
    </Form>
  );
}

export default function Command() {
  const [md, setMd] = useState("Loading…");
  const [loading, setLoading] = useState(true);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);

  async function load(force = false) {
    if (loadInFlight) {
      await loadInFlight;
      return;
    }
    let resolve!: () => void;
    loadInFlight = new Promise<void>((r) => (resolve = r));
    try {
      const list = await listAccounts();
      const account = list.find((a) => a.active);
      setAccounts(list);
      setActiveId(account?.id ?? null);
      if (!account) throw new Error("No Claude account found. Run `opencode auth login anthropic`.");

      const cached = await getCachedUsage(account.id);
      const age = cached ? Date.now() - cached.fetchedAt : Infinity;

      if (!force && cached && age < RATE_LIMIT_MS) {
        setMd(buildMarkdown(cached.data, account.label, cached.fetchedAt));
        setLoading(false);
        return;
      }

      // Check persisted 429 flag before hitting the network
      const rateLimitedUntil = await getRateLimitedUntil(account.id);
      if (rateLimitedUntil != null && Date.now() < rateLimitedUntil) {
        const waitMin = Math.ceil((rateLimitedUntil - Date.now()) / 60_000);
        showToast({
          style: Toast.Style.Failure,
          title: "Rate limited by API",
          message: `Retry in ~${waitMin}m`,
        });
        if (cached) {
          setMd(buildMarkdown(cached.data, account.label, cached.fetchedAt));
        } else {
          setMd(`# Rate Limited\n\nThe Claude API returned HTTP 429. Retry in ~${waitMin}m.`);
        }
        setLoading(false);
        return;
      }

      const toast = await showToast({
        style: Toast.Style.Animated,
        title: "Fetching usage",
        message: "Calling Claude API…",
      });
      const data = await fetchUsage(account);
      await clearRateLimitedUntil(account.id);
      const fetchedAt = await setCachedUsage(account.id, data);
      setMd(buildMarkdown(data, account.label, fetchedAt));
      toast.style = Toast.Style.Success;
      toast.title = "Usage fetched";
      toast.message = undefined;
      await refreshMenuBar();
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

  async function switchAccount(account: Account) {
    try {
      await run(OPENCODE_BIN, ["auth", "switch", "anthropic", account.id]);
      setLoading(true);
      await loadInFlight;
      await load();
      showToast({ style: Toast.Style.Success, title: `Switched to ${account.label}` });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast({ style: Toast.Style.Failure, title: "Switch failed", message: msg });
    }
  }

  async function onRenamed(label: string) {
    setLoading(true);
    await loadInFlight;
    await load();
    await refreshMenuBar();
    showToast({ style: Toast.Style.Success, title: `Renamed to ${label}` });
  }

  useEffect(() => {
    load();
  }, []);

  const activeAccount = accounts.find((a) => a.id === activeId);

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
              load(true);
            }}
          />
          {accounts.length > 0 && (
            <ActionPanel.Submenu title="Switch Account" shortcut={{ modifiers: ["cmd"], key: "s" }}>
              {accounts.map((a) => (
                <Action
                  key={a.id}
                  title={a.label}
                  icon={a.id === activeId ? Icon.CircleProgress100 : Icon.Circle}
                  onAction={() => switchAccount(a)}
                />
              ))}
            </ActionPanel.Submenu>
          )}
          {activeAccount && (
            <Action.Push
              title="Rename Current Account"
              shortcut={{ modifiers: ["cmd", "shift"], key: "r" }}
              target={<RenameForm account={activeAccount} onRenamed={onRenamed} />}
            />
          )}
        </ActionPanel>
      }
    />
  );
}
