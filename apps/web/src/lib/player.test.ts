import { describe, expect, test } from "bun:test";
import { ORPCError } from "@orpc/client";
import type Hls from "hls.js";
import { capHlsLevels, planStreams, type StreamChoice } from "./player.ts";

type FakeHls = Pick<Hls, "levels" | "autoLevelCapping">;

// Level setters must never run: they would lock hls.js into manual mode.
function fakeHls(urls: readonly string[][]): FakeHls {
  const hls = {
    levels: urls.map((url) => ({ url })),
    autoLevelCapping: -1,
    set nextLevel(_: number) {
      throw new Error("manual mode");
    },
    set currentLevel(_: number) {
      throw new Error("manual mode");
    },
    set loadLevel(_: number) {
      throw new Error("manual mode");
    },
  };
  return hls as unknown as FakeHls;
}

describe("capHlsLevels", () => {
  test("a downward cap picks the highest matching level", () => {
    const hls = fakeHls([["/stored/v-720/"], ["/stored/v-1080/"], ["/other/"]]);
    expect(capHlsLevels(hls, ["v-1080", "v-720"])).toBe(true);
    expect(hls.autoLevelCapping).toBe(1);
  });

  test("null restores the ceiling", () => {
    const hls = fakeHls([["/stored/v-720/"]]);
    capHlsLevels(hls, ["v-720"]);
    expect(capHlsLevels(hls, null)).toBe(true);
    expect(hls.autoLevelCapping).toBe(-1);
  });

  test("no matching level leaves the ceiling alone and fails", () => {
    const hls = fakeHls([["/other/"]]);
    expect(capHlsLevels(hls, ["v-720"])).toBe(false);
    expect(hls.autoLevelCapping).toBe(-1);
  });
});

describe("planStreams", () => {
  const streams = { audioStreamIndex: 2, subtitleStreamIndex: 4 };
  /** A server that refuses these Stream indexes and answers the choice it plans. */
  const refusing =
    (refused: number[]) =>
    async (choice: StreamChoice): Promise<StreamChoice> => {
      if (Object.values(choice).some((index) => refused.includes(index ?? -1)))
        throw new ORPCError("CONFLICT");
      return choice;
    };

  const cases: [name: string, refused: number[], expected: StreamChoice][] = [
    ["everything playable stays", [], streams],
    ["refused subtitles keep the audio", [4], { audioStreamIndex: 2 }],
    ["refused audio keeps the subtitles", [2], { subtitleStreamIndex: 4 }],
    ["both refused play the defaults", [2, 4], {}],
  ];
  test.each(cases)(
    "preferred Streams give way: %s",
    async (_name, refused, expected) => {
      expect(await planStreams(streams, true, refusing(refused))).toEqual(
        expected,
      );
    },
  );

  test("a picked Stream that can't play is refused", async () => {
    await expect(planStreams(streams, false, refusing([2]))).rejects.toThrow(
      ORPCError,
    );
  });
});
