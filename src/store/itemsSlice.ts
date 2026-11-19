import ItemsData from "@/data/itemData";
import { createSlice, type PayloadAction } from "@reduxjs/toolkit";
import { REMEMBER_REHYDRATED } from "redux-remember";

interface ItemState {
  amount: number;
  manuallyChanged?: boolean;
}

export interface ItemsState {
  [key: string]: ItemState;
}

const itemInitialState: ItemState = {
  amount: 0,
  manuallyChanged: false,
};

const initialState: Record<string, ItemState> = Object.keys(ItemsData).reduce((acc, itemName) => {
  if (itemName.startsWith("bottle")) return acc; // bottles are added manually below
  acc[itemName] = { ...itemInitialState };
  return acc;
}, {} as Record<string, ItemState>);

// Manually add bottles (duplicated items with different storage keys)
initialState["bottle1"] = { ...itemInitialState };
initialState["bottle2"] = { ...itemInitialState };
initialState["bottle3"] = { ...itemInitialState };
initialState["bottle4"] = { ...itemInitialState };
// Track bomb capacity separately from bombs, since it can be upgraded independently of the number of bombs carried.
initialState["bombcapacity"] = { ...itemInitialState, amount: 10 };

export const itemsSlice = createSlice({
  name: "items",
  initialState,
  reducers: {
    resetItems: (_state, action: PayloadAction<Record<string, { amount: number }> | undefined>) => {
      const presetState = action.payload;
      if (!presetState) return initialState;
      const merged: Record<string, ItemState> = { ...initialState };
      for (const [key, value] of Object.entries(presetState)) {
        merged[key] = { ...itemInitialState, ...value };
      }
      return merged;
    },
    setItemCount: (state, action: PayloadAction<{ itemName: string; count: number }>) => {
      const { itemName, count } = action.payload;
      if (state[itemName] === undefined) {
        state[itemName] = { ...itemInitialState };
      }
      state[itemName].amount = count;
      state[itemName].manuallyChanged = true;
    },
    incrementItemCount: (state, action: PayloadAction<{ itemName: string; decrement: boolean; skipFirstImgOnCollect: boolean; storageKey?: string }>) => {
      const { itemName, decrement, skipFirstImgOnCollect, storageKey } = action.payload;
      const itemData = ItemsData[itemName as keyof typeof ItemsData];
      const maxCount = itemData.maxCount - (skipFirstImgOnCollect ? 1 : 0);

      // This accounts for multiple items from the same item (i.e. bottles)
      const storageKeyUsed = storageKey || itemName;
      if (state[storageKeyUsed] === undefined) {
        state[storageKeyUsed] = { ...itemInitialState };
      }
      const currentCount = state[storageKeyUsed].amount;

      if (decrement) {
        state[storageKeyUsed].amount = (currentCount - 1 + (maxCount + 1)) % (maxCount + 1);
      } else {
        state[storageKeyUsed].amount = (currentCount + 1) % (maxCount + 1);
      }
      state[storageKeyUsed].manuallyChanged = true;
    },
    updateMultipleItems: (state, action: PayloadAction<Record<string, number>>) => {
      Object.entries(action.payload).forEach(([itemName, count]) => {
        if (state[itemName].manuallyChanged) {
          if (state[itemName].amount !== count) {
            return;
          } else { // If the count is the same as the current count, we can assume that the manually changed value was meant to sync with the new count, so we can reset the manually changed flag
            state[itemName].manuallyChanged = false;
          }
        }
        state[itemName].amount = count;
      });
    },
    /** Applies autotracked item counts over any manual changes. */
    syncItemsFromAutotracker: (state, action: PayloadAction<Record<string, number>>) => {
      for (const [itemName, count] of Object.entries(action.payload)) {
        if (state[itemName] === undefined) state[itemName] = { ...itemInitialState };
        state[itemName].amount = count;
        state[itemName].manuallyChanged = false;
      }
    },
  },
  extraReducers: (builder) => {
    builder.addCase(REMEMBER_REHYDRATED, (_state, action) => {
      const rehydrated = (action as unknown as { payload: Record<string, unknown> }).payload.items as Record<string, ItemState> | undefined;
      if (!rehydrated) return initialState;
      // Start from current initial state (has any new items), overlay persisted values
      const merged = { ...initialState };
      for (const [key, value] of Object.entries(rehydrated)) {
        merged[key] = { ...itemInitialState, ...value };
      }
      return merged;
    });
  },
});

export const { setItemCount, incrementItemCount, updateMultipleItems, syncItemsFromAutotracker, resetItems } = itemsSlice.actions;
export default itemsSlice.reducer;
