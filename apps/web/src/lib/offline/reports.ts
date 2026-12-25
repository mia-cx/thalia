import type { ThaliaClient } from "../api.ts";
import type { createProgressQueue } from "../offline-progress.ts";

/** Where a download's playback is, and whether it counts as watched. */
export type PlaybackPosition = { positionSeconds: number; completed: boolean };

/** Takes what a download's player reports, on the online player's cadence. */
export type DownloadReports = {
  /** Playback began. */
  start(position: PlaybackPosition): void;
  /** A heartbeat, a pause or the end. */
  progress(position: PlaybackPosition): void;
  /** The player closed after playback began. */
  stop(position: PlaybackPosition): Promise<void>;
};

type SessionCalls = Pick<
  ThaliaClient["playback"],
  "open" | "start" | "progress" | "stop"
>;

export type DownloadReportsOptions = {
  userId: string;
  itemId: string;
  versionId: string;
  queue: Pick<
    ReturnType<typeof createProgressQueue>,
    "record" | "settle" | "flush"
  >;
  server: SessionCalls;
  /** Sends the last report, which has to outlive the page. */
  lastWord: Pick<SessionCalls, "stop">;
};

// How long stop waits for a report in flight.
const stopWaitMs = 3_000;

/**
 * Reports a download's playback to the server as a session, as a streamed one
 * does, so it shows as playing and counts as a play. Every position goes in
 * the offline queue first and leaves it once the server has it, so one that
 * can't be sent arrives later. The session opens as soon as the server
 * answers, which can be midway through.
 */
export function downloadReports(
  options: DownloadReportsOptions,
): DownloadReports {
  const { userId, itemId, versionId, queue, server } = options;
  let scope: { sessionId: string; itemId: string } | undefined;
  let started = false;
  /** Stop went out; a session that opens after it has nobody left to stop it. */
  let closed = false;
  let creditsStart: number | null = null;
  /** The newest position not sent yet; an older one is worth nothing. */
  let waiting: ReturnType<typeof queue.record> | undefined;
  let sending: Promise<void> | undefined;

  function record({ positionSeconds, completed }: PlaybackPosition) {
    return queue.record({
      userId,
      itemId,
      versionId,
      positionSeconds,
      // Reaching the credits counts as watched.
      completed:
        completed || (creditsStart !== null && positionSeconds >= creditsStart),
    });
  }

  /** Opens and starts the session where an earlier attempt left off. */
  async function live(positionSeconds: number) {
    if (scope === undefined) {
      const opened = await server.open({ itemId, versionId });
      creditsStart = opened.creditsStartSeconds;
      scope = { sessionId: opened.sessionId, itemId };
      if (closed) {
        await server.stop({ ...scope, positionSeconds });
        throw new Error("The player closed before its session opened.");
      }
    }
    if (!started) {
      await server.start({ ...scope, positionSeconds });
      started = true;
    }
    return scope;
  }

  async function run() {
    while (waiting !== undefined) {
      const entry = waiting;
      waiting = undefined;
      const { positionSeconds, completed } = entry;
      try {
        const session = await live(positionSeconds);
        await server.progress({ ...session, positionSeconds, completed });
        queue.settle(entry);
      } catch {
        // It stays queued; the next report tries again.
      }
    }
  }

  function send(position: PlaybackPosition) {
    waiting = record(position);
    sending ??= run().finally(() => {
      sending = undefined;
    });
  }

  return {
    start: send,
    progress: send,
    async stop(position) {
      const entry = record(position);
      waiting = undefined;
      await Promise.race([
        sending,
        new Promise((resolve) => setTimeout(resolve, stopWaitMs)),
      ]);
      closed = true;
      const { positionSeconds, completed } = entry;
      if (scope !== undefined)
        try {
          await options.lastWord.stop({ ...scope, positionSeconds, completed });
          // The server keeps a stop's position only for a started session.
          if (started) queue.settle(entry);
        } catch {
          // It stays queued.
        }
      void queue.flush(userId);
    },
  };
}
