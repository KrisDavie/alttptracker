import { describe, it, expect } from "vitest";
import itemsReducer, { incrementItemCount, syncItemsFromAutotracker, updateMultipleItems } from "@/store/itemsSlice";
import dungeonsReducer, { incrementSmallKeyCount, incrementPrizeCount, setBigKey, toggleDungeonBoss, updateDungeonState } from "@/store/dungeonsSlice";
import type { CheckStatus } from "@/store/checksSlice";
import { autotrackedLocationState } from "@/lib/autotrackSync";

/**
 * "Always persist tracker state with Autotracking": the game is the source of truth over manual
 * changes, for items and checks, and separately for keys.
 */
describe("Autotracking sync", () => {
  describe("Items", () => {
    // Accidentally marked, then unmarked: still flagged as manually changed
    const misclicked = () => {
      let state = itemsReducer(undefined, incrementItemCount({ itemName: "hookshot", decrement: false, skipFirstImgOnCollect: false }));
      state = itemsReducer(state, incrementItemCount({ itemName: "hookshot", decrement: true, skipFirstImgOnCollect: false }));
      return state;
    };

    it("takes the game's count over a manual change", () => {
      const state = itemsReducer(misclicked(), syncItemsFromAutotracker({ hookshot: 1 }));
      expect(state.hookshot).toEqual({ amount: 1, manuallyChanged: false });
    });

    it("keeps the manual change without sync", () => {
      const state = itemsReducer(misclicked(), updateMultipleItems({ hookshot: 1 }));
      expect(state.hookshot.amount).toBe(0);
    });
  });

  describe("Dungeons", () => {
    const sync = (items: boolean, keys: boolean) => ({ items, keys });

    it("takes the game's boss and prize state over manual changes with item sync", () => {
      let state = dungeonsReducer(undefined, toggleDungeonBoss({ dungeon: "ep" }));
      state = dungeonsReducer(state, updateDungeonState({ dungeon: "ep", newState: { bossDefeated: false, prizeCollected: false }, sync: sync(true, false) }));
      expect(state.ep.bossDefeated).toBe(false);
      expect(state.ep.manuallyChanged.bossDefeated).toBe(false);
    });

    it("keeps a manually chosen prize", () => {
      let state = dungeonsReducer(undefined, incrementPrizeCount({ dungeon: "ep", decrement: false }));
      state = dungeonsReducer(state, updateDungeonState({ dungeon: "ep", newState: { prize: "crystal" }, sync: sync(true, true) }));
      expect(state.ep.prize).toBe("greenPendant");
    });

    it("takes the game's keys over manual changes with key sync", () => {
      let state = dungeonsReducer(undefined, setBigKey({ dungeon: "pod", hasBigKey: true }));
      state = dungeonsReducer(state, incrementSmallKeyCount({ dungeon: "pod", decrement: false }));
      state = dungeonsReducer(state, updateDungeonState({ dungeon: "pod", newState: { bigKey: false, smallKeys: 0 }, sync: sync(false, true) }));
      expect(state.pod.bigKey).toBe(false);
      expect(state.pod.manuallyChanged.smallKeys).toBe(0);
    });

    it("keeps manually marked keys without key sync", () => {
      let state = dungeonsReducer(undefined, setBigKey({ dungeon: "pod", hasBigKey: true }));
      state = dungeonsReducer(state, incrementSmallKeyCount({ dungeon: "pod", decrement: false }));
      state = dungeonsReducer(state, updateDungeonState({ dungeon: "pod", newState: { bigKey: false, smallKeys: 0 }, sync: sync(true, false) }));
      expect(state.pod.bigKey).toBe(true);
      expect(state.pod.manuallyChanged.smallKeys).toBe(1);
    });
  });

  describe("Checks", () => {
    const check = (status: Partial<CheckStatus>): CheckStatus => ({ checked: false, logic: "available", manuallyChecked: false, scoutedItems: [], ...status });

    it("marks a location the game has collected even after it was unchecked by hand", () => {
      expect(autotrackedLocationState(check({ manuallyChecked: true }), true, true)).toMatchObject({ checked: true, manuallyChecked: false, autotracked: true });
      expect(autotrackedLocationState(check({ manuallyChecked: true }), true, false)).toBeUndefined();
    });

    it("unchecks locations autotracking checked when the game loses them", () => {
      expect(autotrackedLocationState(check({ checked: true, autotracked: true }), false, true)).toMatchObject({ checked: false, autotracked: false });
      expect(autotrackedLocationState(check({ checked: true, autotracked: true }), false, false)).toBeUndefined();
    });

    it("never unchecks locations checked by hand or by a preset", () => {
      expect(autotrackedLocationState(check({ checked: true, manuallyChecked: true }), false, true)).toBeUndefined();
      expect(autotrackedLocationState(check({ checked: true, autotracked: true, manuallyChecked: true }), false, true)).toBeUndefined();
      expect(autotrackedLocationState(check({ checked: true }), false, true)).toBeUndefined();
    });
  });
});
