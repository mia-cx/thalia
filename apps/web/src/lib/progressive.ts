/** One run of fMP4 bytes that starts near a source second. */
export type FragmentRun = {
  body: ReadableStream<Uint8Array>;
  /** The source second the run's zero timestamp sits at. */
  offset: number;
};

/** Options for attaching a progressive fMP4 stream to a video element through MSE. */
export type ProgressiveOptions = {
  /**
   * Opens a run starting at the given source second. It rejects when the run
   * cannot start; a rejection after `signal` aborts is ignored.
   */
  openRun: (start: number, signal: AbortSignal) => Promise<FragmentRun>;
  /** The stream's MIME, from its codecs. */
  mime: string;
  /** The Version's length; reported durations never pass it. */
  durationSeconds: number | null;
  /** Source second playback starts at. */
  startAt: number;
  onError: () => void;
};

// Stop reading while this much is buffered ahead of the position; resume under the low mark.
const highWaterSeconds = 90;
const lowWaterSeconds = 60;
// A seek landing this far past the buffered end still lets the current fetch reach it.
const reachSeconds = 5;
// On a full buffer drop everything older than this far behind the position.
const trimBehindSeconds = 10;
// How long the browser gets to become playable once the buffer is full.
const startGraceMs = 10_000;

// A queued transcoder is waited on for at most this long.
const queuedGiveUpMs = 60_000;

/**
 * Opens runs of the server's progressive stream. A busy transcoder answers
 * 503 SESSION_QUEUED with Retry-After: the same start is refetched until a
 * minute has passed. The server reports where its first frame sits in the
 * source; its ffmpeg is killed when the request's connection closes.
 */
export function fetchRuns(
  streamUrl: (start: number) => string,
): ProgressiveOptions["openRun"] {
  return async (start, signal) => {
    const queuedSince = Date.now();
    for (;;) {
      const response = await fetch(streamUrl(start), { signal });
      if (
        response.status === 503 &&
        Date.now() - queuedSince <= queuedGiveUpMs
      ) {
        const retryAfter = Number(response.headers.get("retry-after"));
        await response.body?.cancel().catch(() => {});
        await new Promise<void>((resolve) => {
          const timer = setTimeout(
            resolve,
            Number.isFinite(retryAfter) && retryAfter > 0
              ? retryAfter * 1000
              : 1000,
          );
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        signal.throwIfAborted();
        continue;
      }
      if (response.body === null || !response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`The stream answered ${response.status}.`);
      }
      const offset = Number(response.headers.get("x-stream-offset"));
      return {
        body: response.body,
        offset: Number.isFinite(offset) ? offset : start,
      };
    }
  };
}

/**
 * Feeds runs of fMP4 into a SourceBuffer in segments mode. A seek outside
 * the buffer cancels the current run and opens one at the target.
 */
export function attachProgressive(
  video: HTMLVideoElement,
  options: ProgressiveOptions,
): { close(): void } {
  const Source = globalThis.ManagedMediaSource ?? globalThis.MediaSource;
  const mediaSource = new Source();
  // ManagedMediaSource (iOS Safari) disables AirPlay; keep remote playback on plain MediaSource.
  if (Source === globalThis.ManagedMediaSource) {
    video.disableRemotePlayback = true;
  }
  const objectUrl = URL.createObjectURL(mediaSource);
  video.src = objectUrl;

  const closed = new AbortController();
  let buffer: SourceBuffer | undefined;
  let fetching: AbortController | null = null;
  let failed = false;

  const bufferedEnd = () => {
    if (buffer === undefined || buffer.buffered.length === 0) return 0;
    return buffer.buffered.end(buffer.buffered.length - 1);
  };

  const bufferedAhead = () => bufferedEnd() - video.currentTime;

  // A wait that a close or a new fetch cancels.
  const interruptible = (ms: number, current?: AbortController) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), ms);
      const stop = () => {
        clearTimeout(timer);
        resolve();
      };
      closed.signal.addEventListener("abort", stop, { once: true });
      current?.signal.addEventListener("abort", stop, { once: true });
    });

  /** Wait for playback progress, a seek, or a second — whichever lands first. */
  const waitForProgress = (current: AbortController) =>
    new Promise<void>((resolve) => {
      const events = ["timeupdate", "seeking"];
      const done = () => {
        for (const name of events) video.removeEventListener(name, done);
        resolve();
      };
      for (const name of events)
        video.addEventListener(name, done, { once: true });
      void interruptible(1_000, current).then(done);
    });

  // Waits out the buffer's current update. An `updateend` an aborted update
  // left queued must not count, or the next append lands mid-update.
  const settled = async () => {
    while (buffer?.updating)
      await new Promise<void>((resolve) =>
        buffer?.addEventListener("updateend", () => resolve(), { once: true }),
      );
  };

  /**
   * Call with a full buffer. More data cannot help a browser that still can't
   * play at the position, so after a grace period that is a failure. False
   * when the fetch is over.
   */
  const playable = async (current: AbortController): Promise<boolean> => {
    const deadline = Date.now() + startGraceMs;
    while (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
      if (Date.now() >= deadline) {
        fail();
        current.abort();
      }
      if (current.signal.aborted || closed.signal.aborted) return false;
      await waitForProgress(current);
    }
    return true;
  };

  const waitWhileFull = async () => {
    while (bufferedAhead() > lowWaterSeconds && !closed.signal.aborted) {
      await new Promise<void>((resolve) =>
        video.addEventListener("timeupdate", () => resolve(), {
          once: true,
          signal: closed.signal,
        }),
      ).catch(() => {});
    }
  };

  const append = async (
    chunk: Uint8Array,
    current: AbortController,
  ): Promise<boolean> => {
    if (buffer === undefined) return false;
    for (;;) {
      try {
        buffer.appendBuffer(chunk as BufferSource);
        await settled();
        return true;
      } catch (error) {
        if (
          !(error instanceof DOMException) ||
          error.name !== "QuotaExceededError"
        )
          throw error;
      }
      if (current.signal.aborted || closed.signal.aborted) return false;
      if (!(await playable(current))) return false;
      // The buffer is full: drop old data, or when nothing is evictable wait
      // for playback to make room.
      const end = Math.max(0, video.currentTime - trimBehindSeconds);
      if (end > 0) {
        buffer.remove(0, end);
        await settled();
        continue;
      }
      await waitForProgress(current);
    }
  };

  // A failure waits to be reported until the buffer runs dry; a new run cancels it.
  let pendingFailure: AbortController | null = null;

  /** Reports the failure once the viewer can see it: when playback can't go on. */
  const fail = () => {
    if (failed || pendingFailure !== null) return;
    const report = () => {
      pendingFailure = null;
      failed = true;
      options.onError();
    };
    if (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) return report();
    pendingFailure = new AbortController();
    const signal = AbortSignal.any([pendingFailure.signal, closed.signal]);
    video.addEventListener("waiting", report, { once: true, signal });
  };

  async function streamFrom(start: number) {
    pendingFailure?.abort();
    pendingFailure = null;
    fetching?.abort();
    fetching = new AbortController();
    const current = fetching;
    // Drop a half-appended segment before the new run's first bytes; abort
    // works whenever the source is open, not only mid-update.
    if (buffer !== undefined && mediaSource.readyState === "open") {
      buffer.abort();
      await settled();
    }
    let run: FragmentRun;
    try {
      run = await options.openRun(start, current.signal);
    } catch {
      if (!current.signal.aborted && !closed.signal.aborted) fail();
      return;
    }
    if (current.signal.aborted || closed.signal.aborted) {
      await run.body.cancel().catch(() => {});
      return;
    }
    if (buffer !== undefined) {
      try {
        buffer.timestampOffset = run.offset;
      } catch {
        fail();
        return;
      }
    }
    const reader = run.body.getReader();
    // A superseded run stops producing, even mid-read; close aborts it too.
    current.signal.addEventListener(
      "abort",
      () => void reader.cancel().catch(() => {}),
      { once: true },
    );
    const stopped = () => current.signal.aborted || closed.signal.aborted;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (stopped()) return;
        if (!(await append(value, current))) return;
        if (bufferedAhead() > highWaterSeconds) {
          if (!(await playable(current))) return;
          await waitWhileFull();
        }
      }
    } catch {
      if (!stopped()) fail();
      return;
    }
    if (stopped()) return;
    // The stream ended: natural end near the duration is fine, else an error.
    const end =
      options.durationSeconds !== null &&
      bufferedEnd() >= options.durationSeconds - 1;
    if (end) {
      try {
        mediaSource.endOfStream();
      } catch {
        // The element is detached or already ended.
      }
    } else if (!closed.signal.aborted) {
      fail();
    }
  }

  video.addEventListener(
    "seeking",
    () => {
      if (buffer === undefined) return;
      const target = video.currentTime;
      const ranges = buffer.buffered;
      for (let i = 0; i < ranges.length; i++) {
        const start = ranges.start(i);
        const end = ranges.end(i);
        if (target >= start && target <= end) return;
        if (target > end && target - end <= reachSeconds && fetching !== null)
          return;
      }
      void streamFrom(target);
    },
    { signal: closed.signal },
  );

  mediaSource.addEventListener(
    "sourceopen",
    () => {
      // A reopen (after endOfStream, or a detach) reuses the buffer and keeps
      // the user's position; only the first open initializes.
      if (buffer !== undefined) return;
      if (options.durationSeconds !== null) {
        try {
          mediaSource.duration = options.durationSeconds;
        } catch {
          // An open-ended stream still plays; duration comes from the data.
        }
      }
      try {
        buffer = mediaSource.addSourceBuffer(options.mime);
      } catch {
        // The browser refuses the stream's codecs.
        fail();
        return;
      }
      buffer.mode = "segments";
      video.currentTime = options.startAt;
      void streamFrom(options.startAt);
    },
    { signal: closed.signal },
  );

  return {
    /** Aborts the fetch and detaches the media source. */
    close() {
      closed.abort();
      fetching?.abort();
      fetching = null;
      URL.revokeObjectURL(objectUrl);
    },
  };
}
