import type { DownloadRecord, Downloads } from "./store.ts";

/** Reads bytes `start` up to `end` of a file; fewer when the file ends before. */
export type ReadBytes = (start: number, end: number) => Promise<Uint8Array>;

/** A download's file read in place while its transfer still writes it. */
export type GrowingFile = {
  /** The size the finished file has. */
  size(): Promise<number>;
  /** Whether every byte has landed. */
  whole(): boolean;
  /** Reads a range, waiting for the download to reach its end. */
  read: ReadBytes;
  /** Reads what is on disk of a range now, without waiting. */
  peek: ReadBytes;
  /** Streams a range as the download reaches it; cancelling stops the wait. */
  stream(start: number, end: number): ReadableStream<Uint8Array>;
  /** Whether a read waits for bytes that no running download will bring. */
  stuck(): boolean;
};

// The browser refuses a read when the transfer wrote between opening the file
// and reading it, which hits about one read in ten; the next try reopens it.
const readAttempts = 10;

const stopped = (record: DownloadRecord | undefined) =>
  record === undefined ||
  record.state === "paused" ||
  record.state === "failed";

/**
 * Reads the media of the download of `versionId` while it downloads. Reads
 * past what is flushed wait on the store's progress and never touch the
 * network. `onStuck` runs when a read waits and the download isn't running;
 * the read still goes on if the download does. Aborting `signal` rejects
 * every wait.
 */
export function growingFile(
  downloads: Pick<Downloads, "subscribe" | "file">,
  versionId: string,
  signal: AbortSignal,
  onStuck: () => void,
): GrowingFile {
  let record: DownloadRecord | undefined;
  const waits = new Set<() => void>();
  const stuck = () => waits.size > 0 && stopped(record);
  const unsubscribe = downloads.subscribe((snapshot) => {
    record = snapshot.records.find((entry) => entry.versionId === versionId);
    for (const check of [...waits]) check();
    if (stuck()) onStuck();
  });
  signal.addEventListener("abort", unsubscribe, { once: true });

  /** Resolves once the record passes `test`. */
  function until(
    test: (record: DownloadRecord) => boolean,
    cancelled: AbortSignal = signal,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const settle = (done: () => void) => {
        waits.delete(check);
        cancelled.removeEventListener("abort", abort);
        done();
      };
      const abort = () => settle(() => reject(cancelled.reason));
      const check = () => {
        if (record !== undefined && test(record)) settle(resolve);
      };
      if (cancelled.aborted) return reject(cancelled.reason);
      cancelled.addEventListener("abort", abort, { once: true });
      waits.add(check);
      check();
      if (waits.has(check) && stopped(record)) onStuck();
    });
  }

  const readFile: ReadBytes = async (start, end) => {
    if (end <= start) return new Uint8Array(0);
    for (let attempt = 1; ; attempt += 1) {
      try {
        const file = await downloads.file(versionId);
        return new Uint8Array(await file.slice(start, end).arrayBuffer());
      } catch (error) {
        if (attempt === readAttempts) throw error;
      }
    }
  };

  const size = async () => {
    // The size is unknown while a server that names none is still sending.
    await until(({ bytes }) => bytes > 0);
    return record?.bytes ?? 0;
  };

  return {
    size,
    whole: () => record?.state === "complete",
    async read(start, end) {
      const last = Math.min(end, await size());
      await until(({ flushed }) => flushed >= last);
      return readFile(start, last);
    },
    peek: (start, end) => readFile(start, Math.min(end, record?.flushed ?? 0)),
    stream(start, end) {
      const cancelled = new AbortController();
      const either = AbortSignal.any([signal, cancelled.signal]);
      let at = start;
      return new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            await until(({ flushed }) => flushed > at, either);
            const bytes = await readFile(
              at,
              Math.min(end, record?.flushed ?? 0),
            );
            if (bytes.length === 0)
              throw new Error("The download is shorter than its record says.");
            at += bytes.length;
            controller.enqueue(bytes);
            if (at >= end) controller.close();
          },
          cancel: () => cancelled.abort(),
        },
        { highWaterMark: 0 },
      );
    },
    stuck,
  };
}
