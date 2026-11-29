import { TabsContent } from "@/components/ui/tabs";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import type { SettingsState } from "@/store/settingsSlice";
import { SettingHelp, SettingSelect, SettingSwitch } from "../SettingControls";

interface TrackerSettingsTabProps {
  settings: SettingsState;
  updateSetting: <K extends keyof SettingsState>(key: K, value: SettingsState[K]) => void;
  autotrackProtocol: "sni" | "qusb2snes";
  setAutotrackProtocol: (protocol: "sni" | "qusb2snes") => void;
  autotrackHost: string;
  setAutotrackHost: (host: string) => void;
  autotrackPort: number;
  setAutotrackPort: (port: number) => void;
}

/** A titled panel grouping related settings. */
function SettingsGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-md border border-border bg-muted/30 p-3">
      <h3 className="mb-3 border-b border-border pb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
      <div className="flex flex-col gap-3">{children}</div>
    </section>
  );
}

/** Settings that only apply while the setting above them is on. */
function SubSettings({ children }: { children: React.ReactNode }) {
  return <div className="ml-1 flex flex-col gap-3 border-l-2 border-border pl-3">{children}</div>;
}

export function TrackerSettingsTab({
  settings,
  updateSetting,
  autotrackProtocol,
  setAutotrackProtocol,
  autotrackHost,
  setAutotrackHost,
  autotrackPort,
  setAutotrackPort,
}: TrackerSettingsTabProps) {
  return (
    <TabsContent value="tracker" className="flex-1 flex flex-col mt-2 outline-none">
      <Card className="flex-1">
        <CardHeader className="pb-3">
          <CardTitle className="text-sm">Tracker Settings</CardTitle>
          <CardDescription>Display, map mode, and autotracker config</CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-start">
          <div className="flex flex-col gap-4">
            <SettingsGroup title="Map">
              <SettingSelect
                label="Map Mode"
                description="Where the Light and Dark World maps are shown. None hides them. Normal shows them next to the tracker, Compact uses smaller maps and Vertical stacks the two worlds. The Popout options show the maps in a separate window instead."
                value={settings.mapMode}
                onChange={(v) => updateSetting("mapMode", v as SettingsState["mapMode"])}
                options={[
                  { value: "off", label: "None" },
                  { value: "normal", label: "Normal" },
                  { value: "compact", label: "Compact" },
                  { value: "vertical", label: "Vertical" },
                  { value: "popoutNormal", label: "Popout Normal" },
                  { value: "popoutVertical", label: "Popout Vertical" },
                ]}
              />
              <SettingSelect
                label="Connection Lines"
                description="In entrance modes, draw lines on the map between entrances that lead into the same place. Caves draws them for multi-entrance caves (connectors), Dungeons for multi-entrance dungeons, All for both."
                value={settings.connectionLinesMode}
                onChange={(v) => updateSetting("connectionLinesMode", v as SettingsState["connectionLinesMode"])}
                options={[
                  { value: "none", label: "None" },
                  { value: "caves", label: "Caves" },
                  { value: "dungeons", label: "Dungeons" },
                  { value: "all", label: "All" },
                ]}
              />
              <SettingSwitch
                label="Always show Connection Lines on Hover"
                description="Always draw an entrance's connection lines while hovering it on the map, or hovering a dungeon's square on the item tracker, whatever the Connection Lines setting (including None) or the map's hide-lines button."
                checked={settings.showConnectionLinesOnHover}
                onChange={(v) => updateSetting("showConnectionLinesOnHover", v)}
              />
            </SettingsGroup>
            <SettingsGroup title="Autotracking">
              <SettingSwitch label="Enable Autotracking" description="Read your items, keys, dungeon progress and checked locations from the running game through SNI or QUsb2snes, so you don't have to track by hand." checked={settings.autotracking} onChange={(v) => updateSetting("autotracking", v)} />
              <SubSettings>
                <SettingSwitch
                  label="Always persist tracker state with Autotracking for Items and checks when matching"
                  description="The game is the source of truth for items, defeated bosses, collected prizes and checked locations, even after you change them by hand. Locations are marked as soon as the game has them; ones you checked by hand are never unchecked, and ones autotracking checked are unchecked again if the game loses them (a reset or crash). When off, anything you change by hand stays until the game catches up to it."
                  checked={settings.autotrackSyncItems}
                  disabled={!settings.autotracking}
                  onChange={(v) => updateSetting("autotrackSyncItems", v)}
                />
                <SettingSwitch
                  label="Always persist tracker state with Autotracking for keys when matching"
                  description="The game is the source of truth for small and big keys, replacing any keys you add or remove by hand. Turn this off to mark keys you don't have yet (for example to see what they would open in logic)."
                  checked={settings.autotrackSyncKeys}
                  disabled={!settings.autotracking}
                  onChange={(v) => updateSetting("autotrackSyncKeys", v)}
                />
              </SubSettings>
              <SettingSelect
                label="Protocol"
                description="The program the tracker talks to for autotracking: SNI (gRPC, default port 8190) or QUsb2snes (websocket, default port 23074). Changing it resets the port to that default."
                value={autotrackProtocol}
                onChange={(v) => {
                  const proto = v as "sni" | "qusb2snes";
                  setAutotrackProtocol(proto);
                  setAutotrackPort(proto === "sni" ? 8190 : 23074);
                }}
                disabled={!settings.autotracking}
                options={[
                  { value: "sni", label: "SNI gRPC" },
                  { value: "qusb2snes", label: "QUsb2snes" },
                ]}
              />
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <div className="flex items-center gap-1.5">
                    <Label className={`text-xs ${settings.autotracking ? "" : "text-muted-foreground"}`}>Host</Label>
                    <SettingHelp label="Host" description="Address of the computer running SNI or QUsb2snes. Use localhost when it runs on this computer." />
                  </div>
                  <Input value={autotrackHost} disabled={!settings.autotracking} onChange={(e) => setAutotrackHost(e.target.value)} className="h-7 text-xs" />
                </div>
                <div className="space-y-1">
                  <div className="flex items-center gap-1.5">
                    <Label className={`text-xs ${settings.autotracking ? "" : "text-muted-foreground"}`}>Port</Label>
                    <SettingHelp label="Port" description="Port SNI or QUsb2snes is listening on." />
                  </div>
                  <Input type="number" value={autotrackPort} disabled={!settings.autotracking} onChange={(e) => setAutotrackPort(parseInt(e.target.value) || 0)} className="h-7 text-xs" />
                </div>
              </div>
            </SettingsGroup>
            <SettingsGroup title="Logic">
              <SettingSwitch
                label="Assume old man access on item collect"
                description="When the old man item has been collected, assume logical access to Old Man S&Q spot without placing Old Man rescue caves"
                checked={settings.assumeOldManOnCollect}
                onChange={(v) => updateSetting("assumeOldManOnCollect", v)}
              />
            </SettingsGroup>
          </div>
          <div className="flex flex-col gap-4">
            <SettingsGroup title="Display">
              <SettingSwitch label="Always Count Dungeon Items" description="Include dungeon items (maps, compasses, small keys, big keys and prizes) in dungeon chest counters even when they stay in their own dungeon. When off, counters only count the checks that hold items shuffled outside of the dungeon." checked={!!(settings.includeDungeonItemsInCounter ?? false)} onChange={(v) => updateSetting("includeDungeonItemsInCounter", v)} />
              <SettingSwitch label="Coloured Chests" description="Colour dungeon chest counters by the logic status of their remaining checks. When off, counters are plain white." checked={settings.colouredChests} onChange={(v) => updateSetting("colouredChests", v)} />
              <SettingSwitch label="Show Map Tooltips" description="Show a tooltip listing a marker's checks and their logic status when hovering it on the map. When off, the hovered marker's name is shown in the status bar instead." checked={settings.showMapTooltips} onChange={(v) => updateSetting("showMapTooltips", v)} />
              <SettingSwitch label="Show Chest Tooltips" description="Show a tooltip listing a dungeon's checks and their logic status when hovering its chest counter." checked={settings.showChestTooltips} onChange={(v) => updateSetting("showChestTooltips", v)} />
              <SettingSwitch
                label="Click to open chest tooltips (when disabled, clicking decrements count)"
                description="When enabled, clicking on a chest will open its tooltip, it will not open on hovering. When disabled, clicking will decrement the chest count and tooltips will open on hover."
                checked={settings.clickToOpenChestTooltips}
                onChange={(v) => updateSetting("clickToOpenChestTooltips", v)}
              />
              <SubSettings>
                <SettingSelect
                  label="Close Chest Tooltips After"
                  description="A chest tooltip opened by clicking closes by itself after this long without the pointer over the chest or its tooltip. Opening another chest's tooltip or pressing Esc also closes it."
                  value={String(settings.chestTooltipTimeout)}
                  onChange={(v) => updateSetting("chestTooltipTimeout", Number(v))}
                  disabled={!settings.clickToOpenChestTooltips}
                  options={[
                    { value: "5", label: "5 seconds" },
                    { value: "10", label: "10 seconds" },
                    { value: "15", label: "15 seconds" },
                    { value: "30", label: "30 seconds" },
                    { value: "60", label: "1 minute" },
                    { value: "0", label: "Never" },
                  ]}
                />
              </SubSettings>
              <SettingSwitch label="Always Show HC/CT Counts" description="Show chest counters for Hyrule Castle and Agahnim's Tower even when small keys stay in their own dungeons (they are always shown with wild or universal keys)." checked={settings.alwaysShowHCCTCounts} onChange={(v) => updateSetting("alwaysShowHCCTCounts", v)} />
              <SettingSwitch label="Always Show Big Keys" description="Show a big key tracker for every dungeon that has one, even when big keys stay in their own dungeon." checked={settings.alwaysShowBigKeys} onChange={(v) => updateSetting("alwaysShowBigKeys", v)} />
              <SettingSwitch label="Always Show Small Keys" description="Show a small key counter for every dungeon, even when small keys stay in their own dungeon." checked={settings.alwaysShowSmallKeys} onChange={(v) => updateSetting("alwaysShowSmallKeys", v)} />
              <SettingSwitch label="Show Key Totals" description="Show small keys as collected / total for the dungeon instead of only the number collected." checked={settings.showKeyTotals} onChange={(v) => updateSetting("showKeyTotals", v)} />
              <SettingSwitch label="Show Inset Boss Square" description="Draw a smaller square inside dungeon markers on the map, coloured by the logic status of the dungeon's boss, with the dungeon's prize once it is known." checked={settings.showInsetBossSquare} onChange={(v) => updateSetting("showInsetBossSquare", v)} />
              <SettingSwitch
                label="Use old style dungeon squares in entrance"
                description="In entrance modes when a dungeon is placed, display only a single coloured square with the colour of the dungeon label. This will remove logical colouring from dungeon squares on the map in entrance modes."
                checked={settings.useOldStyleDungeonSquares}
                onChange={(v) => updateSetting("useOldStyleDungeonSquares", v)}
              />
            </SettingsGroup>
            <SettingsGroup title="Event Log">
              <SettingSelect
                label="Mode"
                description="A running log of tracker events, such as items picked up while autotracking. Attached shows it below the tracker, Popout opens it in a separate window."
                value={settings.eventLogMode}
                onChange={(v) => updateSetting("eventLogMode", v as SettingsState["eventLogMode"])}
                options={[
                  { value: "off", label: "Off" },
                  { value: "attached", label: "Attached" },
                  { value: "popout", label: "Popout" },
                ]}
              />
              <SubSettings>
                <SettingSwitch
                  label="Log Triforce Pieces"
                  description="In triforce hunt goals, add an event log entry for every triforce piece collected while autotracking. Needs the event log to be on."
                  checked={settings.logTriforcePieces}
                  disabled={settings.eventLogMode === "off"}
                  onChange={(v) => updateSetting("logTriforcePieces", v)}
                />
              </SubSettings>
            </SettingsGroup>
            <SettingsGroup title="Sessions">
              <SettingSwitch
                label="New Instance on Refresh"
                description="Refreshing a tracker, map or event log window starts a new session with the same preset instead of reloading the current one. The current session stays saved in Recent Sessions, and the session's other windows switch to the new one."
                checked={settings.newInstanceOnRefresh}
                onChange={(v) => updateSetting("newInstanceOnRefresh", v)}
              />
            </SettingsGroup>
          </div>
        </CardContent>
      </Card>
    </TabsContent>
  );
}
