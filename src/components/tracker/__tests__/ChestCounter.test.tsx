import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import userEvent from "@testing-library/user-event";
import { act, fireEvent } from "@testing-library/react";
import ChestCounter from "../ChestCounter";
import { renderWithStore, createTestStore } from "./renderWithStore";
import { setBigKey, incrementSmallKeyCount } from "@/store/dungeonsSlice";
import { setSettings } from "@/store/settingsSlice";

function getCountEl() {
  // The inner div holding the number sits inside the chest sprite container.
  // It's the descendant containing only the numeric text.
  return document.querySelector("div.font-roboto") as HTMLElement;
}

/** Left click decrements the count only with click-to-open tooltips off (on by default) */
function clickDecrementsStore() {
  const store = createTestStore();
  store.dispatch(setSettings({ clickToOpenChestTooltips: false }));
  return store;
}

describe("ChestCounter", () => {
  it("right-clicking on a fresh counter marks all chests collected (display = 0)", async () => {
    const user = userEvent.setup();
    renderWithStore(<ChestCounter dungeon="toh" />);
    const el = getCountEl();
    // Initial display equals total locations minus dungeon items (per default settings).
    expect(Number(el.textContent)).toBeGreaterThan(0);

    await user.pointer({ target: el, keys: "[MouseRight]" });

    expect(el.textContent).toBe("0");
  });

  it("right-click does not display 1 when big key tracked but location not checked (Bug 1 regression)", async () => {
    const user = userEvent.setup();
    const store = createTestStore();
    // Simulate the player tracking the big key manually without the location
    // being checked. Previously this drove `numChecks` negative and made the
    // chest counter unable to reach 0.
    store.dispatch(setBigKey({ dungeon: "toh", hasBigKey: true }));
    store.dispatch(incrementSmallKeyCount({ dungeon: "toh", decrement: false }));
    renderWithStore(<ChestCounter dungeon="toh" />, { store });
    const el = getCountEl();

    await user.pointer({ target: el, keys: "[MouseRight]" });

    expect(el.textContent).toBe("0");
  });

  it("left-clicking through the counter eventually reaches 0", () => {
    renderWithStore(<ChestCounter dungeon="toh" />, { store: clickDecrementsStore() });
    const el = getCountEl();
    const start = Number(el.textContent);
    expect(start).toBeGreaterThan(0);

    // userEvent is slow per-click; use fireEvent for the loop.
    for (let i = 0; i < start; i++) {
      fireEvent.click(el);
    }

    expect(el.textContent).toBe("0");
  });

  it("left-clicking past 0 wraps back to the full count", () => {
    renderWithStore(<ChestCounter dungeon="toh" />, { store: clickDecrementsStore() });
    const el = getCountEl();
    const start = Number(el.textContent);

    for (let i = 0; i < start; i++) fireEvent.click(el);
    expect(el.textContent).toBe("0");

    fireEvent.click(el);
    expect(Number(el.textContent)).toBe(start);
  });

  it("EP shows 3 chests by default (6 chests minus 3 dungeon items, no phantom prize subtraction)", () => {
    // EP totalLocations: chests=6, bigkey=true, map=true, compass=true,
    // prize=true (vanilla). Default settings: wildBigKeys=false, wildMaps=false,
    // wildCompasses=false, prizeShuffle=vanilla. The prize is NOT in
    // dungeonChecks (locationMapper filters it out for vanilla), so we should
    // subtract only big key + map + compass = 3 \u2192 display = 3.
    renderWithStore(<ChestCounter dungeon="ep" />);
    const el = getCountEl();
    expect(Number(el.textContent)).toBe(3);
  });
});

describe("ChestCounter click-to-open tooltips", () => {
  function setup(chestTooltipTimeout = 15) {
    const store = createTestStore();
    store.dispatch(setSettings({ clickToOpenChestTooltips: true, showChestTooltips: true, chestTooltipTimeout }));
    renderWithStore(
      <>
        <ChestCounter dungeon="toh" />
        <ChestCounter dungeon="ep" />
      </>,
      { store },
    );
    const [toh, ep] = Array.from(document.querySelectorAll("div.font-roboto")).map((el) => el as HTMLElement);
    return { store, toh, ep, opened: () => store.getState().trackerState.openedChestTooltip };
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("closes the tooltip after the timeout", () => {
    const { toh, opened } = setup();
    fireEvent.click(toh);
    expect(opened()).toBe("toh");
    act(() => vi.advanceTimersByTime(14_999));
    expect(opened()).toBe("toh");
    act(() => vi.advanceTimersByTime(1));
    expect(opened()).toBeNull();
  });

  it("restarts the timeout while the pointer moves over the chest", () => {
    const { toh, opened } = setup();
    fireEvent.click(toh);
    act(() => vi.advanceTimersByTime(10_000));
    fireEvent.pointerMove(toh);
    act(() => vi.advanceTimersByTime(10_000));
    expect(opened()).toBe("toh");
    act(() => vi.advanceTimersByTime(5_000));
    expect(opened()).toBeNull();
  });

  it("gives the timeout to the newly opened chest", () => {
    const { toh, ep, opened } = setup();
    fireEvent.click(toh);
    act(() => vi.advanceTimersByTime(10_000));
    fireEvent.click(ep);
    act(() => vi.advanceTimersByTime(10_000));
    expect(opened()).toBe("ep");
    act(() => vi.advanceTimersByTime(5_000));
    expect(opened()).toBeNull();
  });

  it("never closes by itself when the timeout is off", () => {
    const { toh, opened } = setup(0);
    fireEvent.click(toh);
    act(() => vi.advanceTimersByTime(600_000));
    expect(opened()).toBe("toh");
  });

  it("closes the tooltip on Esc", () => {
    const { toh, opened } = setup();
    fireEvent.click(toh);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(opened()).toBeNull();
  });
});
