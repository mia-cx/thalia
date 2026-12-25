import type { PlannedTracks, StreamChoice } from "./player.ts";

/** A Stream of a Version, as the Item detail lists it. */
export type VersionStream = {
  index: number;
  kind: "video" | "audio" | "subtitle";
  language: string | null;
  default: boolean;
  forced: boolean;
};

/** Track languages to look for, named as the account keeps them; null has no preference. */
export type Languages = {
  audioLanguage: string | null;
  /** `"off"` plays without subtitles. */
  subtitleLanguage: string | null;
};

/** One spelling per language, so `eng` and `en` match; undefined for a missing or undetermined one. */
function canonical(language: string | null): string | undefined {
  if (language === null || language === "und") return undefined;
  try {
    return new Intl.Locale(language).toString();
  } catch {
    // Files can carry any text as a tag.
    return language;
  }
}

/** The languages playing now. A Version without subtitles says nothing about them. */
export function playingLanguages(tracks: PlannedTracks | undefined): Languages {
  const languageAt = (
    streams: readonly { index: number; language: string | null }[] = [],
    index: number | null | undefined,
  ) => streams.find((stream) => stream.index === index)?.language ?? null;
  const subtitlesOff =
    tracks !== undefined &&
    tracks.subtitleStreams.length > 0 &&
    tracks.subtitleStreamIndex === null;
  return {
    audioLanguage: languageAt(tracks?.audioStreams, tracks?.audioStreamIndex),
    subtitleLanguage: subtitlesOff
      ? "off"
      : languageAt(tracks?.subtitleStreams, tracks?.subtitleStreamIndex),
  };
}

/**
 * Picks a Version's Streams in these languages, the file's default first.
 * A language the Version lacks is left out, so the server picks that Stream.
 */
export function matchStreams(
  { audioLanguage, subtitleLanguage }: Languages,
  streams: readonly VersionStream[],
): StreamChoice {
  const choice: StreamChoice = {};
  const find = (kind: VersionStream["kind"], language: string | null) => {
    const wanted = canonical(language);
    if (wanted === undefined) return undefined;
    const matches = streams.filter(
      (stream) =>
        stream.kind === kind &&
        canonical(stream.language) === wanted &&
        !(kind === "subtitle" && stream.forced),
    );
    return matches.find((stream) => stream.default) ?? matches[0];
  };
  const audio = find("audio", audioLanguage);
  if (audio !== undefined) choice.audioStreamIndex = audio.index;
  if (subtitleLanguage === "off") {
    choice.subtitleStreamIndex = null;
    return choice;
  }
  const subtitle = find("subtitle", subtitleLanguage);
  if (subtitle !== undefined) choice.subtitleStreamIndex = subtitle.index;
  return choice;
}
