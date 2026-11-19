import { createSession, getSession } from "./sessionManager";
import { seedSessionStore } from "./sessionHelper";
import { applyLauncherPrefs, loadLauncherPrefs } from "./launchHelpers";
import { initialState as DEFAULT_SETTINGS } from "@/store/settingsSlice";

/**
 * "New instance on refresh": reloading a tracker window starts a fresh session from the preset the
 * current one was launched with, instead of reloading it. The old session stays saved. Windows of
 * the same session (tracker, map and event log popouts) follow the reloaded one to the new session.
 */

const SESSION_PAGES = ["/tracker", "/map", "/event-log"];
const channelName = (instanceId: string) => `alttptracker_instance_${instanceId}`;

function isReload(): boolean {
  const [navigation] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  return navigation?.type === "reload";
}

function urlWithInstance(instanceId: string): string {
  const url = new URL(window.location.href);
  url.searchParams.set("id", instanceId);
  return url.pathname + url.search + url.hash;
}

/**
 * Runs before the store is created (it reads the instance id from the URL). On a reload with the
 * option on, creates the new session, points this window's URL at it and tells the other windows.
 */
export async function startNewInstanceOnRefresh(): Promise<void> {
  if (!SESSION_PAGES.includes(window.location.pathname)) return;
  const oldId = new URLSearchParams(window.location.search).get("id");
  if (!oldId || !isReload() || !loadLauncherPrefs().newInstanceOnRefresh) return;

  try {
    const session = await getSession(oldId);
    if (!session) return;

    // The launch settings, with the current launcher preferences (colours, layout...) on top
    const settings = applyLauncherPrefs({ ...DEFAULT_SETTINGS, ...session.settings }, loadLauncherPrefs());
    const startingItems = session.startingItems ?? {};
    const created = await createSession(settings, session.name, session.spriteName, session.presetId, undefined, startingItems);
    await seedSessionStore(created.id, settings, startingItems, session.presetId);

    window.history.replaceState(window.history.state, "", urlWithInstance(created.id));
    const channel = new BroadcastChannel(channelName(oldId));
    channel.postMessage({ newInstanceId: created.id });
    channel.close();
  } catch (err) {
    // Fall back to reloading the current session
    console.error("Failed to start a new instance on refresh", err);
  }
}

/** Follows another window of this session to the new session it started on refresh. */
export function followInstanceSwitches(instanceId: string): void {
  if (!SESSION_PAGES.includes(window.location.pathname)) return;
  const channel = new BroadcastChannel(channelName(instanceId));
  channel.onmessage = (e: MessageEvent<{ newInstanceId?: string }>) => {
    if (e.data?.newInstanceId) window.location.replace(urlWithInstance(e.data.newInstanceId));
  };
}
