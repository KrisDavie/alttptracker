import { useSelector } from "react-redux";
import type { RootState } from "../../store/store";
import { entranceConnectorGroups } from "../../data/entranceConnections";
import { locationsData, entranceLocations, locationForWorldState } from "../../data/locationsData";
import { isHiddenPairedDoor } from "@/lib/dropdowns";
import { getDungeonIdForEntry } from "@/lib/logic/locationMapper";

export default function EntranceLinesOverlay() {
  const mapMode = useSelector((state: RootState) => state.settings.mapMode);
  const worldState = useSelector((state: RootState) => state.settings.worldState);
  const entranceMode = useSelector((state: RootState) => state.settings.entranceMode);
  const zelgaWoods = useSelector((state: RootState) => state.settings.zelgaWoods);
  // The map's eye button can hide the lines or show another mode for now, without changing the setting
  const savedConnectionLinesMode = useSelector((state: RootState) => state.settings.connectionLinesMode);
  const connectionLinesModeOverride = useSelector((state: RootState) => state.trackerState.connectionLinesModeOverride);
  const connectionLinesHidden = useSelector((state: RootState) => state.trackerState.connectionLinesHidden);
  const connectionLinesMode = connectionLinesHidden ? "none" : (connectionLinesModeOverride ?? savedConnectionLinesMode);
  const connectionLineColor = useSelector((state: RootState) => state.settings.connectionLineColor);
  const entrances = useSelector((state: RootState) => state.entrances);

  const showOnHover = useSelector((state: RootState) => state.settings.showConnectionLinesOnHover);
  const hoveredMarker = useSelector((state: RootState) => state.trackerState.hoveredMarker);
  const hoveredDungeon = useSelector((state: RootState) => state.trackerState.hoveredDungeon);
  const hovering = showOnHover && (!!hoveredMarker || !!hoveredDungeon);

  if (mapMode === "off" || entranceMode === "none" || (connectionLinesMode === "none" && !hovering)) return null;

  const groupedLinks = new Map<string, string[]>(); // groupId -> array of overworld location names

  // Reverse mapping from vanilla entrance name to its group id
  const vanillaToGroup = new Map<string, string>();
  for (const [groupId, group] of Object.entries(entranceConnectorGroups)) {
    for (const vanillaName of group.entrances) {
      vanillaToGroup.set(vanillaName, groupId);
    }
  }

  for (const [owName, entranceData] of Object.entries(entrances)) {
    // Hidden paired doors (see isHiddenPairedDoor) aren't drawn on the map, so
    // skip their links too — this removes the tiny drop↔door connector line.
    if (isHiddenPairedDoor(owName, entranceMode, zelgaWoods)) continue;
    if (entranceData.to) {
      const groupId = vanillaToGroup.get(entranceData.to);
      if (groupId) {
        if (!groupedLinks.has(groupId)) {
          groupedLinks.set(groupId, []);
        }
        groupedLinks.get(groupId)!.push(owName);
      } else if (entranceData.to.startsWith("Generic Connector")) {
        const groupId = entranceData.to;
        if (groupId) {
          if (!groupedLinks.has(`${groupId}`)) {
            groupedLinks.set(`${groupId}`, []);
          }
          groupedLinks.get(`${groupId}`)!.push(owName);
        }
      }
    }
  }

  const isVertical = mapMode === "vertical" || mapMode === "popoutVertical";
  const w1 = ["inverted", "inverted_1", "standverted"].includes(worldState) ? "dw" : "lw";
  
  // Calculate absolute % coordinates based on layout
  const getCoords = (owName: string) => {
    const baseLoc = entranceLocations[owName] || locationsData[owName];
    if (!baseLoc) return null;
    const loc = locationForWorldState(owName, baseLoc, worldState);

    let xPercent = (loc.x / 512) * 100;
    let yPercent = (loc.y / 512) * 100;

    const mapIndex = loc.world === w1 ? 0 : 1;

    if (isVertical) {
      // 2 maps stacked
      yPercent = (yPercent / 2) + (mapIndex * 50);
    } else {
      // compact and normal
      xPercent = (xPercent / 2) + (mapIndex * 50);
    }

    return { x: xPercent, y: yPercent };
  };

  const linesToDraw: { x1: number; y1: number; x2: number; y2: number; groupType: "cave" | "dungeon"; id: string }[] = [];

  // Groups the hovered entrance or dungeon belongs to
  const hoveredGroups = new Set<string>();
  if (hovering) {
    for (const [groupId, owNames] of groupedLinks.entries()) {
      if (
        (hoveredMarker && owNames.includes(hoveredMarker)) ||
        (hoveredDungeon && owNames.some((name) => getDungeonIdForEntry(entrances[name]?.to ?? "") === hoveredDungeon))
      ) {
        hoveredGroups.add(groupId);
      }
    }
  }

  for (const [groupId, owNames] of groupedLinks.entries()) {
    let group = entranceConnectorGroups[groupId];
    if (!group && groupId.startsWith("Generic Connector")) {
      group = {
        type: "cave",
        entrances: owNames
      }
    }
    if (!hoveredGroups.has(groupId)) {
      if (connectionLinesMode === "none") continue;
      if (connectionLinesMode === "caves" && group.type === "dungeon") continue;
      if (connectionLinesMode === "dungeons" && group.type === "cave") continue;
    }
    
    if (owNames.length >= 2) {
      const coords = owNames.map(name => getCoords(name)).filter(c => c !== null) as { x: number; y: number }[];
      
      // Draw fully connected graph
      for (let i = 0; i < coords.length; i++) {
        for (let j = i + 1; j < coords.length; j++) {
          linesToDraw.push({
            x1: coords[i].x,
            y1: coords[i].y,
            x2: coords[j].x,
            y2: coords[j].y,
            groupType: group.type ?? "cave",
            id: `${groupId}-${i}-${j}`,
          });
        }
      }
    }
  }

  if (linesToDraw.length === 0) return null;

  return (
    <svg className="absolute inset-0 w-full h-full pointer-events-none z-8">
      {linesToDraw.map(line => (
        <line
          key={line.id}
          x1={`${line.x1}%`}
          y1={`${line.y1}%`}
          x2={`${line.x2}%`}
          y2={`${line.y2}%`}
          stroke={connectionLineColor}
          strokeWidth="2"
        />
      ))}
    </svg>
  );
}