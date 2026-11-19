import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LAUNCHER_PREFS_KEY } from "@/lib/launchHelpers";
import type { TrackerSession } from "@/lib/sessionManager";

const sessions = new Map<string, TrackerSession>();
const createSession = vi.fn(async (settings: TrackerSession["settings"], name?: string, spriteName?: string, presetId?: string, _id?: string, startingItems?: Record<string, number>) => {
  const session = { id: "newid", name: name ?? "", createdAt: 0, lastAccessedAt: 0, settings, spriteName, presetId, startingItems };
  sessions.set(session.id, session);
  return session;
});
const seedSessionStore = vi.fn(async () => {});

vi.mock("@/lib/sessionManager", () => ({ getSession: async (id: string) => sessions.get(id), createSession }));
vi.mock("@/lib/sessionHelper", () => ({ seedSessionStore }));

const { startNewInstanceOnRefresh, followInstanceSwitches } = await import("@/lib/refreshInstance");

function setNavigation(type: NavigationTimingType) {
  vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type } as PerformanceNavigationTiming]);
}

function setOption(enabled: boolean) {
  localStorage.setItem(LAUNCHER_PREFS_KEY, JSON.stringify({ newInstanceOnRefresh: enabled }));
}

describe("New instance on refresh", () => {
  beforeEach(() => {
    sessions.clear();
    sessions.set("oldid", {
      id: "oldid",
      name: "My run",
      createdAt: 0,
      lastAccessedAt: 0,
      settings: { worldState: "inverted", entranceMode: "crossed" },
      spriteName: "link",
      presetId: "some-preset",
      startingItems: { boots: 1 },
    });
    window.history.replaceState(null, "", "/tracker?id=oldid");
    setOption(true);
    setNavigation("reload");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    createSession.mockClear();
    seedSessionStore.mockClear();
    localStorage.clear();
  });

  it("starts a new session from the launch preset on reload", async () => {
    await startNewInstanceOnRefresh();
    expect(createSession).toHaveBeenCalledOnce();
    const [settings, name, sprite, presetId, , startingItems] = createSession.mock.calls[0];
    expect(settings).toMatchObject({ worldState: "inverted", entranceMode: "crossed", newInstanceOnRefresh: true });
    expect([name, sprite, presetId, startingItems]).toEqual(["My run", "link", "some-preset", { boots: 1 }]);
    expect(seedSessionStore).toHaveBeenCalledWith("newid", settings, { boots: 1 }, "some-preset");
    expect(window.location.search).toBe("?id=newid");
    expect(sessions.has("oldid")).toBe(true);
  });

  it.each([
    ["the option is off", () => setOption(false)],
    ["the page was not reloaded", () => setNavigation("navigate")],
    ["the page is the launcher", () => window.history.replaceState(null, "", "/?id=oldid")],
    ["the session is unknown", () => sessions.clear()],
  ])("reloads the current session when %s", async (_label, setup) => {
    setup();
    const before = window.location.pathname + window.location.search;
    await startNewInstanceOnRefresh();
    expect(createSession).not.toHaveBeenCalled();
    expect(window.location.pathname + window.location.search).toBe(before);
  });

  it("tells the session's other windows to switch", async () => {
    const listener = new BroadcastChannel("alttptracker_instance_oldid");
    const received = new Promise((resolve) => (listener.onmessage = (e) => resolve(e.data)));
    await startNewInstanceOnRefresh();
    await expect(received).resolves.toEqual({ newInstanceId: "newid" });
    listener.close();
  });

  it("moves a window to the new session when told to", async () => {
    window.history.replaceState(null, "", "/map?id=oldid");
    const replace = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, pathname: "/map", href: "http://localhost/map?id=oldid", replace });
    followInstanceSwitches("oldid");
    const sender = new BroadcastChannel("alttptracker_instance_oldid");
    sender.postMessage({ newInstanceId: "newid" });
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/map?id=newid"));
    sender.close();
  });
});
