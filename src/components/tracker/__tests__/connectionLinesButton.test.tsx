import { describe, it, expect } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import OWMap from "@/components/layouts/Map/OWMap";
import { createTestStore, renderWithStore } from "./renderWithStore";
import { setSettings } from "@/store/settingsSlice";

/** The eye button next to the connections list: left click hides/shows lines, right click cycles the mode for now. */
describe("Connection lines button", () => {
  const setup = (connectionLinesMode: "caves" | "dungeons" | "all" | "none" = "all") => {
    const store = createTestStore();
    store.dispatch(setSettings({ entranceMode: "crossed", connectionLinesMode }));
    // The second map (Dark World in open) holds the connections list and the eye button
    renderWithStore(<OWMap world="dw" />, { store });
    return { store, button: screen.getByRole("button", { name: /connection lines/i }) };
  };

  it("sits to the right of the connections list button", () => {
    setup();
    const list = screen.getByRole("button", { name: "Open connections list" });
    expect(list.nextElementSibling).toBe(screen.getByRole("button", { name: /connection lines/i }));
  });

  it("toggles the lines with a left click", () => {
    const { store, button } = setup();
    fireEvent.click(button);
    expect(store.getState().trackerState.connectionLinesHidden).toBe(true);
    fireEvent.click(button);
    expect(store.getState().trackerState.connectionLinesHidden).toBe(false);
  });

  it("cycles Caves → Dungeons → All with a right click without changing the saved setting", () => {
    const { store, button } = setup("caves");
    fireEvent.contextMenu(button);
    expect(store.getState().trackerState.connectionLinesModeOverride).toBe("dungeons");
    fireEvent.contextMenu(button);
    expect(store.getState().trackerState.connectionLinesModeOverride).toBe("all");
    fireEvent.contextMenu(button);
    expect(store.getState().trackerState.connectionLinesModeOverride).toBe("caves");
    expect(store.getState().settings.connectionLinesMode).toBe("caves");
  });

  it("shows hidden lines again when the mode is cycled", () => {
    const { store, button } = setup("none");
    fireEvent.click(button);
    fireEvent.contextMenu(button);
    expect(store.getState().trackerState.connectionLinesHidden).toBe(false);
    expect(store.getState().trackerState.connectionLinesModeOverride).toBe("caves");
  });
});
