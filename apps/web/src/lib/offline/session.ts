import { get } from "svelte/store";
import {
  type GrowingFile,
  growingFile,
  type ReadBytes,
} from "../downloads/growing.ts";
import type { DownloadRecord, Downloads } from "../downloads/index.ts";
import {
  cannotPlay,
  heartbeatMs,
  type PlannedTracks,
  type PlayerNotice,
  type StreamChoice,
  stalled,
} from "../player.ts";
import { attachProgressive } from "../progressive.ts";
import { browserDecodes, offlinePlan } from "./playable.ts";
import type { DownloadReports } from "./reports.ts";
import type { SubtitleSource } from "./subtitles.ts";

/** One offline playback attempt: a download's File on a video element. */
export type DownloadPlayback = {
  video: HTMLVideoElement;
  /** The download to play. */
  record: Pick<
    DownloadRecord,
    "versionId" | "container" | "streams" | "subtitles"
  >;
  /** Where the download is kept: `file` reads its media by Version id, a subtitle by name. */
  downloads: Pick<Downloads, "subscribe" | "file" | "prioritise">;
  /** The Version's probed length; reported positions never pass it. */
  durationSeconds: number | null;
  /** Where to start, in seconds; null starts at the beginning. */
  startAt: number | null;
  /** Starts loaded but paused, so a paused viewer stays paused across a switch. */
  paused?: boolean;
  choice: StreamChoice;
  /** The choice is only preferred: a Stream that can't play gives way to the default. */
  preferred: boolean;
  onNotice: (notice: PlayerNotice) => void;
  onTracks: (tracks: PlannedTracks) => void;
  /** Takes the position as playback begins, while it plays, on pause, at the end and on close; absent records nothing. */
  reports?: DownloadReports;
};

type SubtitleOption = PlannedTracks["subtitleStreams"][number] & {
  source: (media: ReadBytes) => Promise<SubtitleSource>;
};

// Embedded subtitle codecs drawn offline, by the probe's names: text, ASS and images.
const drawnCodecs = new Set([
  "subrip",
  "ass",
  "ssa",
  "webvtt",
  "hdmv_pgs_subtitle",
  "dvd_subtitle",
]);

/**
 * The subtitles a download offers: its Matroska text, ASS and image tracks, then
 * the stored files saved with it, numbered past every embedded Stream.
 */
function subtitleOptions({
  record,
  downloads,
}: Pick<DownloadPlayback, "record" | "downloads">): SubtitleOption[] {
  const embedded = record.streams.filter(
    (stream) => stream.kind === "subtitle",
  );
  const matroska = record.container?.match(/mkv|matroska|webm/) != null;
  const next =
    Math.max(-1, ...record.streams.map((stream) => stream.index)) + 1;
  return [
    ...embedded.flatMap((stream, position) =>
      matroska && drawnCodecs.has(stream.codec)
        ? [
            {
              index: stream.index,
              codec: stream.codec,
              language: stream.language,
              title: stream.title,
              forced: stream.forced,
              source: async (read: ReadBytes) => ({
                kind: "embedded" as const,
                read,
                position,
                forced: stream.forced,
              }),
            },
          ]
        : [],
    ),
    ...record.subtitles.map((track, offset) => ({
      index: next + offset,
      codec: track.format,
      language: track.language,
      title: null,
      forced: track.forced,
      source: async () => ({
        kind: "file" as const,
        file: await downloads.file(track.name),
        format: track.format,
      }),
    })),
  ];
}

// Less than this buffered past the playhead, playback has run dry.
const dryAheadSeconds = 1;

/** How many seconds past the playhead are buffered. */
function bufferedAhead({ buffered, currentTime }: HTMLVideoElement): number {
  for (let i = 0; i < buffered.length; i += 1)
    // The first frame can sit just past the start.
    if (
      buffered.start(i) <= currentTime + dryAheadSeconds &&
      buffered.end(i) >= currentTime
    )
      return buffered.end(i) - currentTime;
  return 0;
}

/**
 * Plays a download from browser storage with no server: the File is remuxed
 * to fragmented MP4 in the page and fed through Media Source Extensions, and
 * the chosen subtitles are drawn over it. A download that is still running
 * plays what is on disk and buffers where it runs out; one that stopped
 * starts again. Progress goes to `reports` on the online player's cadence.
 * A download this browser can't play reports why instead.
 */
export function playDownload(options: DownloadPlayback): {
  close(options?: { completed?: boolean }): Promise<void>;
} {
  const { video, record, downloads, onNotice } = options;
  const { streams } = record;
  const events = new AbortController();
  let closing = false;
  let progressive: { close(): void } | undefined;
  const releases: (() => void)[] = [];
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  // As online, only a session that started playing has progress to record.
  let started = false;
  let growing: GrowingFile | undefined;

  const position = () =>
    options.durationSeconds === null
      ? video.currentTime
      : Math.min(video.currentTime, options.durationSeconds);

  const now = () => ({ positionSeconds: position(), completed: video.ended });
  const report = () => {
    if (started) options.reports?.progress(now());
  };

  const on = (type: keyof HTMLMediaElementEventMap, listener: () => void) =>
    video.addEventListener(type, listener, { signal: events.signal });

  const refuse = (message: string) => {
    if (!closing) onNotice({ title: cannotPlay, message, retry: false });
  };

  /** Says so once playback needs bytes that a stopped download won't bring. */
  const checkDry = () => {
    if (growing?.stuck() && bufferedAhead(video) < dryAheadSeconds)
      onNotice(stalled);
  };

  /** The media: a whole File, or a reader that follows its download. */
  async function openMedia(): Promise<Blob | GrowingFile> {
    const { versionId } = record;
    const saved = get(downloads).records.find(
      (entry) => entry.versionId === versionId,
    );
    if (saved === undefined || saved.state === "complete")
      return downloads.file(versionId);
    growing = growingFile(downloads, versionId, events.signal, checkDry);
    await downloads.prioritise(versionId);
    return growing;
  }

  const subtitles = subtitleOptions(options);
  const { subtitleStreamIndex } = options.choice;
  const chosenSubtitle = subtitles.find(
    (option) => option.index === subtitleStreamIndex,
  );
  // Unless the viewer chose, a forced track shows and others wait to be asked.
  const shownSubtitle =
    subtitleStreamIndex === undefined ||
    (options.preferred && subtitleStreamIndex !== null)
      ? (chosenSubtitle ?? subtitles.find((option) => option.forced))
      : chosenSubtitle;

  async function showSubtitle(media: ReadBytes) {
    if (shownSubtitle === undefined) return;
    try {
      const source = await shownSubtitle.source(media);
      const { showSubtitles } = await import("./subtitles.ts");
      if (closing) return;
      const shown = await showSubtitles(video, source);
      if (closing) shown.close();
      else releases.push(() => shown.close());
    } catch (error) {
      // Playback goes on without them.
      console.error(error);
    }
  }

  async function open() {
    let plan = offlinePlan(
      streams,
      browserDecodes,
      options.choice.audioStreamIndex,
    );
    if (options.preferred && "reason" in plan)
      plan = offlinePlan(streams, browserDecodes);
    const asked = options.choice.audioStreamIndex ?? null;
    options.onTracks({
      audioStreams: streams
        .filter((stream) => stream.kind === "audio")
        .map(({ index, codec, channels, language, title }) => ({
          index,
          codec,
          channels,
          language,
          title,
        })),
      subtitleStreams: subtitles.map(({ source: _, ...option }) => option),
      audioStreamIndex: "reason" in plan ? asked : plan.audioStreamIndex,
      subtitleStreamIndex: shownSubtitle?.index ?? null,
      creditsStartSeconds: null,
      quality: { original: null, rungs: [], storedVariantIds: [] },
    });
    if ("reason" in plan) {
      refuse(`${plan.reason}.`);
      return;
    }
    // The n-th audio Stream of the probe is the n-th audio track of the File.
    const audio =
      plan.audioStreamIndex === null
        ? null
        : streams
            .filter((stream) => stream.kind === "audio")
            .findIndex((stream) => stream.index === plan.audioStreamIndex);
    // Mediabunny loads only when a download plays.
    const { openRemux } = await import("./remux.ts");
    const media = await openMedia();
    const remux = await openRemux(media);
    releases.push(() => remux.dispose());
    if (closing) return;
    const prepared = await remux.prepare(audio, plan.convert);
    if (closing) return;
    if (!browserDecodes(prepared.mime)) {
      refuse("This browser can't play this download.");
      return;
    }
    on("error", () => onNotice(stalled));
    on("waiting", checkDry);
    on("playing", () => {
      if (started) return;
      started = true;
      options.reports?.start(now());
    });
    on("pause", () => {
      if (!video.ended) report();
    });
    on("ended", () => report());
    heartbeat = setInterval(() => {
      if (!video.paused) report();
    }, heartbeatMs);
    progressive = attachProgressive(video, {
      openRun: async (start) => ({ body: prepared.run(start), offset: 0 }),
      mime: prepared.mime,
      durationSeconds: remux.durationSeconds ?? options.durationSeconds,
      startAt: options.startAt ?? 0,
      onError: () => onNotice(stalled),
    });
    void showSubtitle(
      media instanceof Blob
        ? async (start, end) =>
            new Uint8Array(await media.slice(start, end).arrayBuffer())
        : media.peek,
    );
    if (!options.paused)
      void video.play().catch(() => {
        // The browser refused autoplay; the controls stay ready for a click.
      });
  }

  const opened = open().catch((error: unknown) => {
    // Closing cuts off a read that waits for the download.
    if (closing) return;
    console.error(error);
    refuse("Thalia can't read this download.");
  });

  return {
    /** Reports the last position, stops the remux and subtitles and releases the video element. `completed` marks it watched; safe to call twice. */
    async close(close?: { completed?: boolean }) {
      if (closing) return;
      const final = now();
      if (close?.completed === true) final.completed = true;
      closing = true;
      clearInterval(heartbeat);
      events.abort();
      progressive?.close();
      video.removeAttribute("src");
      video.load();
      const stopped = started ? options.reports?.stop(final) : undefined;
      await opened;
      for (const release of releases) release();
      await stopped;
    },
  };
}
