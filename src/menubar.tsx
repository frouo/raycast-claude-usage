import { Color, Icon, Keyboard, launchCommand, LaunchType, MenuBarExtra } from "@raycast/api";
import { useEffect, useState } from "react";
import {
  clearRateLimitedUntil,
  fetchUsage,
  formatReset,
  getCachedUsage,
  getRateLimitedUntil,
  listAccounts,
  RATE_LIMIT_MS,
  setCachedUsage,
  UsageResponse,
} from "./usage";

interface State {
  account?: string;
  data?: UsageResponse;
  fetchedAt?: number;
  error?: string;
}

async function load(force = false): Promise<State> {
  const account = (await listAccounts()).find((a) => a.active);
  if (!account) return { error: "No Claude account found" };

  const cached = await getCachedUsage(account.id);
  const state: State = { account: account.label, ...cached };
  if (!force && cached && Date.now() - cached.fetchedAt < RATE_LIMIT_MS) return state;

  const rateLimitedUntil = await getRateLimitedUntil(account.id);
  if (rateLimitedUntil != null && Date.now() < rateLimitedUntil) return { ...state, error: "Rate limited by API" };

  try {
    const data = await fetchUsage(account);
    await clearRateLimitedUntil(account.id);
    const fetchedAt = await setCachedUsage(account.id, data);
    return { account: account.label, data, fetchedAt };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ...state, error: msg.split("\n")[0] };
  }
}

export default function Command() {
  const [state, setState] = useState<State | null>(null);

  const [loading, setLoading] = useState(true);

  async function refresh(force = false) {
    setLoading(true);
    try {
      setState(await load(force));
    } catch (err) {
      setState({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    refresh();
  }, []);

  const { account, data, fetchedAt, error } = state ?? {};
  // a cached value from a session that has since reset would be wrong
  const stale = data != null && new Date(data.five_hour.resets_at).getTime() < Date.now() && error != null;
  const title = data && !stale ? `${Math.round(data.five_hour.utilization)}%` : "–";

  return (
    <MenuBarExtra
      icon={{ source: "menubar-icon.svg", tintColor: Color.PrimaryText }}
      title={state ? title : undefined}
      isLoading={loading}
    >
      {account && <MenuBarExtra.Section title={account} />}
      {data && !stale && (
        <MenuBarExtra.Section>
          <MenuBarExtra.Item
            title={`Session: ${Math.round(data.five_hour.utilization)}%, resets in ${formatReset(data.five_hour.resets_at)}`}
          />
          <MenuBarExtra.Item
            title={`Weekly: ${Math.round(data.seven_day.utilization)}%, resets in ${formatReset(data.seven_day.resets_at)}`}
          />
          {fetchedAt && <MenuBarExtra.Item title={`Updated at ${new Date(fetchedAt).toLocaleTimeString()}`} />}
        </MenuBarExtra.Section>
      )}
      {error && <MenuBarExtra.Item icon={Icon.Warning} title={error} />}
      <MenuBarExtra.Section>
        <MenuBarExtra.Item title="Refresh" shortcut={Keyboard.Shortcut.Common.Refresh} onAction={() => refresh(true)} />
        <MenuBarExtra.Item
          title="Open Claude Usage"
          onAction={() => launchCommand({ name: "index", type: LaunchType.UserInitiated })}
        />
      </MenuBarExtra.Section>
    </MenuBarExtra>
  );
}
