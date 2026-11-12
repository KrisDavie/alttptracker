import { describe, it, expect } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import AgaOrCastleCountsSquare from "@/components/layouts/CommunityTracker/components/AgaOrCastleCountsSquare";
import EntranceLinesOverlay from "../EntranceLinesOverlay";
import { createTestStore, renderWithStore } from "./renderWithStore";
import { setSettings } from "@/store/settingsSlice";
import { setEntranceLink } from "@/store/entrancesSlice";
import { setHoveredDungeon, setHoveredMarker, toggleConnectionLinesHidden } from "@/store/trackerSlice";

/** Show Connection Lines on Hover: a hovered entrance's lines show whatever the Connection Lines setting. */
describe("Connection lines on hover", () => {
  const setup = (showConnectionLinesOnHover: boolean) => {
    const store = createTestStore();
    store.dispatch(setSettings({ entranceMode: "crossed", connectionLinesMode: "none", showConnectionLinesOnHover }));
    // Two Desert Palace entrances placed: one dungeon connection line
    store.dispatch(setEntranceLink({ entrance: "Links House", to: "Desert Palace Entrance (South)", entranceMode: "crossed" }));
    store.dispatch(setEntranceLink({ entrance: "Dam", to: "Desert Palace Entrance (West)", entranceMode: "crossed" }));
    return store;
  };
  const lineCount = (store: ReturnType<typeof setup>) => renderWithStore(<EntranceLinesOverlay />, { store }).container.querySelectorAll("line").length;

  it("draws no lines with Connection Lines set to None", () => {
    expect(lineCount(setup(true))).toBe(0);
  });

  it("draws the hovered entrance's lines", () => {
    const store = setup(true);
    store.dispatch(setHoveredMarker("Links House"));
    expect(lineCount(store)).toBe(1);
  });

  it("draws the lines of a hovered dungeon square on the item tracker", () => {
    const store = setup(true);
    store.dispatch(setHoveredDungeon("dp"));
    expect(lineCount(store)).toBe(1);
  });

  it("draws them even when the map's eye button hides the lines", () => {
    const store = setup(true);
    store.dispatch(toggleConnectionLinesHidden());
    store.dispatch(setHoveredMarker("Dam"));
    expect(lineCount(store)).toBe(1);
  });

  it("does nothing with the option off", () => {
    const store = setup(false);
    store.dispatch(setHoveredMarker("Links House"));
    expect(lineCount(store)).toBe(0);
  });

  it("draws Hyrule Castle's lines when its chest counter is hovered", () => {
    const store = createTestStore();
    store.dispatch(setSettings({ entranceMode: "crossed", connectionLinesMode: "none", showConnectionLinesOnHover: true, wildSmallKeys: "wild" }));
    store.dispatch(setEntranceLink({ entrance: "Links House", to: "Hyrule Castle Entrance (South)", entranceMode: "crossed" }));
    store.dispatch(setEntranceLink({ entrance: "Dam", to: "Hyrule Castle Entrance (West)", entranceMode: "crossed" }));
    renderWithStore(<AgaOrCastleCountsSquare />, { store });

    fireEvent.mouseEnter(screen.getByText("HC").parentElement!);
    expect(store.getState().trackerState.hoveredDungeon).toBe("hc");
    expect(renderWithStore(<EntranceLinesOverlay />, { store }).container.querySelectorAll("line").length).toBe(1);

    fireEvent.mouseLeave(screen.getByText("HC").parentElement!);
    expect(store.getState().trackerState.hoveredDungeon).toBeNull();
  });
});
