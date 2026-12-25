import { describe, expect, test } from "bun:test";
import {
  matchStreams,
  playingLanguages,
  type VersionStream,
} from "./languages.ts";
import type { PlannedTracks } from "./player.ts";

const stream = (
  index: number,
  kind: VersionStream["kind"],
  language: string | null,
  flags: Partial<VersionStream> = {},
): VersionStream => ({
  index,
  kind,
  language,
  default: false,
  forced: false,
  ...flags,
});

describe("matchStreams", () => {
  const brazilianDefault = [
    stream(0, "video", null),
    stream(1, "audio", "por", { default: true }),
    stream(2, "audio", "eng"),
    stream(3, "subtitle", "eng", { forced: true }),
    stream(4, "subtitle", "eng"),
  ];
  test.each([
    [
      "a language beats the file's default Stream",
      { audioLanguage: "eng", subtitleLanguage: null },
      brazilianDefault,
      { audioStreamIndex: 2 },
    ],
    [
      "a language the Version lacks leaves the choice to the server",
      { audioLanguage: "jpn", subtitleLanguage: "jpn" },
      brazilianDefault,
      {},
    ],
    [
      "among Streams in the language, the file's default wins",
      { audioLanguage: "eng", subtitleLanguage: null },
      [stream(1, "audio", "eng"), stream(2, "audio", "eng", { default: true })],
      { audioStreamIndex: 2 },
    ],
    [
      "different spellings of a language match",
      { audioLanguage: "en", subtitleLanguage: "ENG" },
      brazilianDefault,
      { audioStreamIndex: 2, subtitleStreamIndex: 4 },
    ],
    [
      "undetermined languages never match",
      { audioLanguage: "und", subtitleLanguage: null },
      [stream(1, "audio", "eng", { default: true }), stream(2, "audio", "und")],
      {},
    ],
    [
      "subtitles skip forced Streams",
      { audioLanguage: null, subtitleLanguage: "eng" },
      brazilianDefault,
      { subtitleStreamIndex: 4 },
    ],
    [
      "subtitles stay off",
      { audioLanguage: null, subtitleLanguage: "off" },
      brazilianDefault,
      { subtitleStreamIndex: null },
    ],
  ])("%s", (_name, languages, streams, expected) => {
    expect(matchStreams(languages, streams)).toEqual(expected);
  });
});

describe("playingLanguages", () => {
  const tracks = {
    audioStreams: [
      { index: 0, codec: "aac", channels: 2, language: "eng", title: null },
      { index: 1, codec: "aac", channels: 6, language: "jpn", title: null },
    ],
    subtitleStreams: [
      { index: 3, codec: "srt", language: "fra", title: null, forced: false },
    ],
    audioStreamIndex: 1,
    subtitleStreamIndex: 3,
    creditsStartSeconds: null,
    quality: { original: null, rungs: [], storedVariantIds: [] },
  } as PlannedTracks;

  test("names the playing audio and subtitles", () => {
    expect(playingLanguages(tracks)).toEqual({
      audioLanguage: "jpn",
      subtitleLanguage: "fra",
    });
  });

  test("subtitles read as off only when the Version has some", () => {
    const off = { ...tracks, subtitleStreamIndex: null };
    expect(playingLanguages(off).subtitleLanguage).toBe("off");
    expect(
      playingLanguages({ ...off, subtitleStreams: [] }).subtitleLanguage,
    ).toBeNull();
  });
});
