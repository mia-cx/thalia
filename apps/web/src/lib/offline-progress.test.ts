import { describe, expect, test } from "bun:test";
import { ORPCError } from "@orpc/client";
import { ServerUnreachable } from "./api.ts";
import {
  createProgressQueue,
  type OfflineProgress,
} from "./offline-progress.ts";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

const update = {
  userId: "mia",
  itemId: "arrival",
  versionId: "original",
  positionSeconds: 600,
  completed: false,
};

describe("offline progress queue", () => {
  test("keeps updates across a reload until the server takes them", async () => {
    const storage = memoryStorage();
    const offline = createProgressQueue({
      storage,
      send: () => Promise.reject(new ServerUnreachable()),
      now: () => new Date("2026-10-21T10:00:00.000Z"),
    });
    offline.record(update);
    expect(await offline.flush("mia")).toBe(1);

    // A reload: a fresh queue over the same storage, now with a server.
    const sent: Omit<OfflineProgress, "userId">[] = [];
    const online = createProgressQueue({
      storage,
      send: async (entry) => {
        sent.push(entry);
        return { progress: null };
      },
    });
    expect(await online.flush("mia")).toBe(0);
    expect(sent).toEqual([
      {
        itemId: "arrival",
        versionId: "original",
        positionSeconds: 600,
        completed: false,
        at: "2026-10-21T10:00:00.000Z",
      },
    ]);
  });

  test("sends only the newest update per Item, and keeps one recorded while sending", async () => {
    const storage = memoryStorage();
    let minute = 0;
    const sent: number[] = [];
    const queue = createProgressQueue({
      storage,
      send: async (entry) => {
        sent.push(entry.positionSeconds);
        if (entry.positionSeconds === 700)
          queue.record({ ...update, positionSeconds: 900, completed: true });
        return { progress: null };
      },
      now: () => new Date(Date.UTC(2026, 9, 21, 10, minute++)),
    });
    queue.record(update);
    queue.record({ ...update, positionSeconds: 700 });
    expect(await queue.flush("mia")).toBe(1);
    expect(await queue.flush("mia")).toBe(0);
    expect(sent).toEqual([700, 900]);
  });

  test("drops what the server refuses for good, and leaves other users' updates", async () => {
    const storage = memoryStorage();
    const refusing = createProgressQueue({
      storage,
      send: () => Promise.reject(new ORPCError("NOT_FOUND")),
    });
    refusing.record(update);
    refusing.record({ ...update, userId: "guest" });
    expect(await refusing.flush("mia")).toBe(0);

    const unreachable = createProgressQueue({
      storage,
      send: () => Promise.reject(new ServerUnreachable()),
    });
    expect(await unreachable.flush("guest")).toBe(1);
  });

  test("resumes from the newest position, the server's or this browser's", async () => {
    const queue = createProgressQueue({
      storage: memoryStorage(),
      // Watched further on another device before this update arrived.
      send: async () => ({
        progress: {
          positionSeconds: 1200,
          completed: false,
          updatedAt: "2026-10-21T11:00:00.000Z",
        },
      }),
      now: () => new Date("2026-10-21T10:00:00.000Z"),
    });
    const server = (positionSeconds: number, updatedAt: string) =>
      queue.remember("mia", "arrival", {
        positionSeconds,
        completed: false,
        updatedAt,
      });
    const resumeAt = () => queue.resumeAt("mia", "arrival");

    expect(resumeAt()).toBeNull();
    server(300, "2026-10-21T09:00:00.000Z");
    expect(resumeAt()).toBe(300);
    expect(queue.resumeAt("guest", "arrival")).toBeNull();

    // Played offline since: an older answer from the server doesn't undo it.
    queue.record(update);
    server(300, "2026-10-21T09:00:00.000Z");
    expect(resumeAt()).toBe(600);

    await queue.flush("mia");
    expect(resumeAt()).toBe(1200);
    // An answer read before that arrives late, with nothing queued any more.
    server(300, "2026-10-21T09:00:00.000Z");
    expect(resumeAt()).toBe(1200);

    queue.record({ ...update, completed: true });
    expect(resumeAt()).toBe(0);
  });
});
