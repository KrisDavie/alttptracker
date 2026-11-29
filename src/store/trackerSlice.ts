import { createSlice } from "@reduxjs/toolkit";
import { REMEMBER_REHYDRATED } from "redux-remember";
import { getSessionInstanceId } from "@/lib/sessionHelper";
import type { ScoutedItem } from "./scoutsSlice";

export interface TrackerState {
   currentMode: "none" | "scout" | "connect" | "generic_connect" |  "entrance_select" | "follower";
   modalOpen: "none" | "mystery" | "entrance" | "connections" | "itemEntrances"
   openedChestTooltip: string | null;
   selectedLocation: string | null;
   selectedEntrance: string | null;
   hoveredMarker: string | null;
   hoveredDungeon: string | null;
   hoveredScout: ScoutedItem | null;
   instanceId: string;
   rehydrated: boolean;
   connectionLinesHidden: boolean;
   /** Connection line active mode, overrides saved setting until reload */
   connectionLinesModeOverride: ConnectionLinesViewMode | null;
}

export type ConnectionLinesViewMode = "caves" | "dungeons" | "all";
const CONNECTION_LINES_CYCLE: ConnectionLinesViewMode[] = ["caves", "dungeons", "all"];

const initialState: TrackerState = {
    currentMode: "none",
    modalOpen: "entrance",
    selectedLocation: null,
    selectedEntrance: null,
    hoveredMarker: null,
    hoveredDungeon: null,
    hoveredScout: null,
    instanceId: getSessionInstanceId(),
    rehydrated: false,
    openedChestTooltip: null,
    connectionLinesHidden: false,
    connectionLinesModeOverride: null,
};

export const trackerSlice = createSlice({
  name: "trackerState",
  initialState,
  reducers: {
    setModalOpen: (state, action) => {
      state.modalOpen = action.payload;
    },
    setModalClose: (state) => {
      state.modalOpen = "none";
    },
    setSelectedEntrance: (state, action: { payload: [string | null, boolean] }) => {
      const [entrance, openModal] = action.payload;
      state.selectedEntrance = entrance;
      state.modalOpen = openModal ? "entrance" : "none";
      // Clearing the selection or opening an entrance's menu ends any pending connection
      // (otherwise the crosshair cursor stays on)
      if ((entrance === null || openModal) && (state.currentMode === "connect" || state.currentMode === "generic_connect")) {
        state.currentMode = "none";
      }
    },
    setSelectedLocation: (state, action) => {
      state.selectedLocation = action.payload;
    },
    toggleConnectionLinesHidden: (state) => {
      state.connectionLinesHidden = !state.connectionLinesHidden;
    },
    /** Caves → Dungeons → All, starting from the mode currently shown; shows the lines if they were hidden. */
    cycleConnectionLinesMode: (state, action: { payload: "none" | ConnectionLinesViewMode }) => {
      const current = state.connectionLinesModeOverride ?? action.payload;
      const index = current === "none" ? -1 : CONNECTION_LINES_CYCLE.indexOf(current);
      state.connectionLinesModeOverride = CONNECTION_LINES_CYCLE[(index + 1) % CONNECTION_LINES_CYCLE.length];
      state.connectionLinesHidden = false;
    },
    setCurrentMode: (state, action) => {
      state.currentMode = action.payload;
    },
    setHoveredDungeon: (state, action) => {
      state.hoveredDungeon = action.payload;
    },
    setHoveredScout: (state, action: { payload: ScoutedItem | null }) => {
      state.hoveredScout = action.payload;
    },
    setHoveredMarker: (state, action) => {
      state.hoveredMarker = action.payload;
    },
    setOpenedChestTooltip: (state, action: { payload: string | null }) => {
      state.openedChestTooltip = action.payload;
    },
  },
  extraReducers: (builder) => {
    builder.addCase(REMEMBER_REHYDRATED, (state) => {
      state.rehydrated = true;
    });
  },
});

export const { setModalOpen, setModalClose, setSelectedEntrance, setSelectedLocation, setCurrentMode, setHoveredDungeon, setHoveredScout, setHoveredMarker, toggleConnectionLinesHidden, cycleConnectionLinesMode, setOpenedChestTooltip } =
  trackerSlice.actions;
export default trackerSlice.reducer;