import { beforeEach, describe, expect, it, vi } from "vitest";
import { deleteMultipleSessionStoreData, deleteSessionStoreData } from "@/lib/idbDriver";
import {
  clearUnpinnedSessions,
  getUnpinnedSessionIds,
  type TrackerSession,
} from "../sessionManager";

vi.mock("@/lib/idbDriver", () => ({
  deleteMultipleSessionStoreData: vi.fn(),
  deleteSessionStoreData: vi.fn(),
}));

function session(id: string, pinned?: boolean): TrackerSession {
  return {
    id,
    name: id,
    createdAt: 1,
    lastAccessedAt: 1,
    settings: {},
    pinned,
  };
}

describe("getUnpinnedSessionIds", () => {
  it("returns only unpinned session IDs", () => {
    const sessions = [
      session("unpinned"),
      session("explicitly-unpinned", false),
      session("pinned", true),
    ];

    expect(getUnpinnedSessionIds(sessions)).toEqual(["unpinned", "explicitly-unpinned"]);
  });

  it("returns no IDs when all sessions are pinned", () => {
    expect(getUnpinnedSessionIds([session("one", true), session("two", true)])).toEqual([]);
  });
});

describe("clearUnpinnedSessions", () => {
  let records: Map<string, TrackerSession>;
  let transactionSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    records = new Map([
      ["regular", session("regular")],
      ["other", session("other", false)],
      ["pinned", session("pinned", true)],
    ]);

    const store = {
      getAll: () => {
        const req = requestWithResult([...records.values()], () => {
          queueMicrotask(() => tx.oncomplete?.(new Event("complete")));
        });
        return req;
      },
      delete: (id: string) => {
        records.delete(id);
        return requestWithResult(undefined);
      },
    };
    const tx = {
      objectStore: () => store,
      oncomplete: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
      onabort: null as ((ev: Event) => void) | null,
      error: null,
    };
    transactionSpy = vi.fn(() => tx);
    const database = {
      transaction: transactionSpy,
    };
    vi.stubGlobal("indexedDB", {
      open: () => requestWithResult(database),
    });
    vi.mocked(deleteMultipleSessionStoreData).mockClear();
    vi.mocked(deleteSessionStoreData).mockClear();
  });

  it("deletes unpinned sessions in a single transaction and batches store cleanup", async () => {
    await expect(clearUnpinnedSessions()).resolves.toBe(2);

    expect([...records.keys()]).toEqual(["pinned"]);
    expect(transactionSpy).toHaveBeenCalledTimes(1);
    expect(deleteMultipleSessionStoreData).toHaveBeenCalledTimes(1);
    expect(deleteMultipleSessionStoreData).toHaveBeenCalledWith(["regular", "other"]);
    expect(deleteSessionStoreData).not.toHaveBeenCalled();
  });

  it("skips store cleanup when no unpinned sessions exist", async () => {
    records = new Map([["pinned", session("pinned", true)]]);

    await expect(clearUnpinnedSessions()).resolves.toBe(0);

    expect([...records.keys()]).toEqual(["pinned"]);
    expect(transactionSpy).toHaveBeenCalledTimes(1);
    expect(deleteMultipleSessionStoreData).not.toHaveBeenCalled();
  });
});

function requestWithResult<T>(result: T, afterSuccess?: () => void): IDBRequest<T> {
  const request = {
    result,
    error: null,
  } as unknown as IDBRequest<T>;
  queueMicrotask(() => {
    request.onsuccess?.call(request, new Event("success"));
    afterSuccess?.();
  });
  return request;
}
