import type { CheckStatus } from "@/store/checksSlice";

/**
 * The autotracked state of a location given whether the game has it collected, or undefined to
 * leave it alone. Without `sync`, manual and existing checks always stay. With `sync`, the game
 * marks collected locations even after manual changes, and unchecks ones autotracking checked
 * when the game loses them (a reset or crash). Checks made by hand or by a preset never are.
 */
export function autotrackedLocationState(current: CheckStatus, collected: boolean, sync: boolean): CheckStatus | undefined {
  if (!sync && (current.manuallyChecked || current.checked)) return undefined;
  if (collected && !current.checked) return { ...current, checked: true, manuallyChecked: false, autotracked: true };
  if (sync && !collected && current.checked && current.autotracked && !current.manuallyChecked) return { ...current, checked: false, autotracked: false };
  return undefined;
}
