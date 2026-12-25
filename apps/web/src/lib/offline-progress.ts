import { get } from "svelte/store";
import { client } from "./api.ts";
import { downloads, downloadsSupported } from "./downloads/index.ts";
import { readFailure } from "./errors.ts";

/** One progress update made without the server, dated when it happened. */
export type OfflineProgress = {
  userId: string;
  itemId: string;
  versionId: string;
  positionSeconds: number;
  completed: boolean;
  /** When it happened, as an ISO date-time. */
  at: string;
};

/** The last known position in an Item, whichever Version it was made on. */
type Position = Pick<OfflineProgress, "positionSeconds" | "completed" | "at">;

/** Progress as the server stores it; null when the user has none on the Item. */
type ServerProgress = (Omit<Position, "at"> & { updatedAt: string }) | null;

export type ProgressQueueDeps = {
  storage: Pick<Storage, "getItem" | "setItem">;
  /** Hands one update to the server and answers what it holds after; throws when it isn't taken. */
  send: (
    update: Omit<OfflineProgress, "userId">,
  ) => Promise<{ progress: ServerProgress }>;
  now?: () => Date;
};

const storageKey = "thalia.offline-progress";
const positionsKey = "thalia.positions";

const sameItem = (a: OfflineProgress, b: OfflineProgress) =>
  a.userId === b.userId && a.itemId === b.itemId;

/**
 * A durable queue of progress made offline, kept in storage until the server
 * takes it. Only the newest update per user and Item is kept, since the
 * server drops anything older than what it holds anyway. Beside the queue it
 * keeps the last known position per user and Item, the server's or this
 * browser's own, so a download resumes without the server.
 */
export function createProgressQueue(deps: ProgressQueueDeps) {
  const read = (): OfflineProgress[] => {
    try {
      const parsed: unknown = JSON.parse(
        deps.storage.getItem(storageKey) ?? "[]",
      );
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  const write = (entries: OfflineProgress[]) => {
    try {
      deps.storage.setItem(storageKey, JSON.stringify(entries));
    } catch {
      // Blocked storage loses offline progress; playback goes on.
    }
  };
  const readPositions = (): Record<string, Position> => {
    try {
      return JSON.parse(deps.storage.getItem(positionsKey) ?? "{}");
    } catch {
      return {};
    }
  };
  const writePosition = (
    userId: string,
    itemId: string,
    position: Position | null,
  ) => {
    const { [`${userId}:${itemId}`]: _, ...rest } = readPositions();
    try {
      deps.storage.setItem(
        positionsKey,
        JSON.stringify(
          position === null
            ? rest
            : {
                ...rest,
                [`${userId}:${itemId}`]: {
                  positionSeconds: position.positionSeconds,
                  completed: position.completed,
                  at: position.at,
                },
              },
        ),
      );
    } catch {
      // Blocked storage keeps no position; the download starts over.
    }
  };
  const pending = (userId: string) =>
    read().filter((entry) => entry.userId === userId);

  let flushing: Promise<number> | undefined;

  /** Keeps the position the server holds, unless this browser knows a newer one: a slow answer can arrive after it. */
  function remember(
    userId: string,
    itemId: string,
    progress: ServerProgress,
  ): void {
    if (progress === null) {
      if (!pending(userId).some((entry) => entry.itemId === itemId))
        writePosition(userId, itemId, null);
      return;
    }
    const known = readPositions()[`${userId}:${itemId}`];
    if (
      known !== undefined &&
      Date.parse(known.at) > Date.parse(progress.updatedAt)
    )
      return;
    writePosition(userId, itemId, { ...progress, at: progress.updatedAt });
  }

  /** Takes one update off the queue; a newer one recorded since stays. */
  const settle = (entry: OfflineProgress) =>
    write(
      read().filter(
        (queued) => !(sameItem(queued, entry) && queued.at === entry.at),
      ),
    );

  /**
   * Sends a user's queued updates, oldest first. An unreachable or failing
   * server stops the run and keeps the rest for the next one; an update the
   * server refuses outright (the Item is gone, or no longer playable) is
   * dropped. Answers how many of the user's updates remain.
   */
  async function run(userId: string): Promise<number> {
    for (const entry of pending(userId)) {
      const { userId: _, ...update } = entry;
      let taken: { progress: ServerProgress } | undefined;
      try {
        taken = await deps.send(update);
      } catch (error) {
        const { code } = readFailure(error);
        if (
          code === "UNREACHABLE" ||
          code === "UNKNOWN" ||
          code === "UNAUTHORIZED"
        )
          break;
      }
      settle(entry);
      if (taken !== undefined) remember(userId, entry.itemId, taken.progress);
    }
    return pending(userId).length;
  }

  return {
    /** Queues an update dated now, replacing any older one for the same Item, and answers it. */
    record(update: Omit<OfflineProgress, "at">): OfflineProgress {
      const entry = {
        ...update,
        at: (deps.now?.() ?? new Date()).toISOString(),
      };
      write([...read().filter((queued) => !sameItem(queued, entry)), entry]);
      writePosition(entry.userId, entry.itemId, entry);
      return entry;
    },
    remember,
    settle,
    /** Where the user left off in an Item, in seconds: 0 once watched, null when unknown. */
    resumeAt(userId: string, itemId: string): number | null {
      const position = readPositions()[`${userId}:${itemId}`];
      if (position === undefined) return null;
      return position.completed ? 0 : position.positionSeconds;
    },
    /** Sends what is queued for `userId`; concurrent calls share one run. */
    flush(userId: string): Promise<number> {
      flushing ??= run(userId).finally(() => {
        flushing = undefined;
      });
      return flushing;
    },
  };
}

/** The browser's offline progress queue, sending through the API client. */
export const offlineProgress = createProgressQueue({
  get storage() {
    return localStorage;
  },
  send: (update) => client.playback.syncProgress(update),
});

/** Asks the server where the user left off in every downloaded Item. */
export async function refreshDownloadPositions(userId: string): Promise<void> {
  if (!downloadsSupported()) return;
  await downloads.restore();
  await refreshPositions(
    userId,
    get(downloads).records.map((record) => record.itemId),
  );
}

/** Asks the server where `userId` left off in each Item, for downloads to resume from; stops when it doesn't answer. */
export async function refreshPositions(
  userId: string,
  itemIds: Iterable<string>,
  signal?: AbortSignal,
): Promise<void> {
  for (const itemId of new Set(itemIds)) {
    try {
      offlineProgress.remember(
        userId,
        itemId,
        await client.playback.getProgress({ itemId }, { signal }),
      );
    } catch (error) {
      const { code } = readFailure(error);
      // An Item that is gone or hidden keeps its last position.
      if (code !== "NOT_FOUND" && code !== "FORBIDDEN") return;
    }
  }
}

const retryMs = 10_000;

/**
 * Sends `userId`'s offline progress now, when the browser comes back online,
 * and every ten seconds while any is left, then reads where downloads resume.
 * Answers the function that stops it.
 */
export function syncOfflineProgress(userId: string): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const flush = async () => {
    clearTimeout(timer);
    const left = await offlineProgress.flush(userId);
    if (stopped) return;
    if (left > 0) timer = setTimeout(flush, retryMs);
    else await refreshDownloadPositions(userId);
  };
  const online = () => void flush();
  addEventListener("online", online);
  void flush();
  return () => {
    stopped = true;
    clearTimeout(timer);
    removeEventListener("online", online);
  };
}
