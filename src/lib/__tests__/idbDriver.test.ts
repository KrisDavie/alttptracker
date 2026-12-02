import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("deleteMultipleSessionStoreData", () => {
  let entries: Map<string, string>;
  let transactionSpy: ReturnType<typeof vi.fn>;
  let deleteSpy: ReturnType<typeof vi.fn<(query: unknown) => IDBRequest<undefined>>>;
  let openCursorSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetModules();
    entries = new Map([
      ["alttptracker_session_s1_items", "{}"],
      ["alttptracker_session_s1_settings", "{}"],
      ["alttptracker_session_s2_items", "{}"],
      ["alttptracker_session_s20_items", "{}"],
      ["alttptracker_session_pinned_items", "{}"],
    ]);

    const tx = {
      objectStore: () => store,
      oncomplete: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
      onabort: null as ((ev: Event) => void) | null,
      error: null,
    };

    const scheduleComplete = () => {
      queueMicrotask(() => tx.oncomplete?.(new Event("complete")));
    };

    deleteSpy = vi.fn((query: unknown) => {
      if (typeof query === "object" && query !== null && "lower" in query && "upper" in query) {
        const range = query as { lower: string; upper: string; upperOpen: boolean };
        for (const key of [...entries.keys()]) {
          const aboveLower = key >= range.lower;
          const belowUpper = range.upperOpen ? key < range.upper : key <= range.upper;
          if (aboveLower && belowUpper) {
            entries.delete(key);
          }
        }
      }
      return requestWithResult(undefined);
    });

    openCursorSpy = vi.fn(() => {
      const keys = [...entries.keys()];
      let idx = 0;
      const req = {
        result: null as unknown,
        error: null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
      };
      const step = () => {
        if (idx < keys.length) {
          const key = keys[idx++];
          req.result = {
            key,
            delete: () => entries.delete(key),
            continue: () => queueMicrotask(step),
          };
          req.onsuccess?.(new Event("success"));
        } else {
          req.result = null;
          req.onsuccess?.(new Event("success"));
          scheduleComplete();
        }
      };
      queueMicrotask(step);
      return req;
    });

    const store = {
      delete: (query: unknown) => {
        const res = deleteSpy(query);
        scheduleComplete();
        return res;
      },
      openCursor: openCursorSpy,
    };

    transactionSpy = vi.fn(() => tx);
    const database = { transaction: transactionSpy };
    vi.stubGlobal("indexedDB", {
      open: () => requestWithResult(database),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("deletes all given sessions in one transaction using exact prefix key ranges", async () => {
    vi.stubGlobal("IDBKeyRange", {
      bound: (lower: string, upper: string, lowerOpen = false, upperOpen = false) => ({
        lower,
        upper,
        lowerOpen,
        upperOpen,
      }),
    });

    const { deleteMultipleSessionStoreData } = await import("../idbDriver");
    await deleteMultipleSessionStoreData(["s1", "s2"]);

    expect(transactionSpy).toHaveBeenCalledTimes(1);
    expect(openCursorSpy).not.toHaveBeenCalled();
    expect(deleteSpy).toHaveBeenCalledTimes(2);
    expect([...entries.keys()]).toEqual([
      "alttptracker_session_s20_items",
      "alttptracker_session_pinned_items",
    ]);
  });

  it("falls back to a single cursor pass when IDBKeyRange is unavailable", async () => {
    vi.stubGlobal("IDBKeyRange", undefined);

    const { deleteMultipleSessionStoreData } = await import("../idbDriver");
    await deleteMultipleSessionStoreData(["s1", "s2"]);

    expect(transactionSpy).toHaveBeenCalledTimes(1);
    expect(openCursorSpy).toHaveBeenCalledTimes(1);
    expect([...entries.keys()]).toEqual([
      "alttptracker_session_s20_items",
      "alttptracker_session_pinned_items",
    ]);
  });

  it("does nothing when given an empty list", async () => {
    const { deleteMultipleSessionStoreData } = await import("../idbDriver");
    await deleteMultipleSessionStoreData([]);

    expect(transactionSpy).not.toHaveBeenCalled();
  });
});

function requestWithResult<T>(result: T): IDBRequest<T> {
  const request = {
    result,
    error: null,
  } as unknown as IDBRequest<T>;
  queueMicrotask(() => request.onsuccess?.call(request, new Event("success")));
  return request;
}
