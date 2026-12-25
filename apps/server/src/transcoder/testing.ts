import type { ReadRate } from "./remux.ts";

const hasCatchup = Bun.spawnSync(["ffmpeg", "-hide_banner", "-h", "long"])
  .stdout.toString()
  .includes("-readrate_catchup");

/**
 * Reads the first 3.5 s of a run at once and the rest in real time, so a 3 s
 * first segment is ready immediately and the next one is not. ffmpeg 8.0 to
 * 8.1.1 count the unread burst, and the gap before a seek, as lag and read it
 * at the catch-up rate, by default barely above real time. A rate this high
 * lifts that limit, which is how ffmpeg 7 behaves.
 */
export const firstSegmentBurst: ReadRate = {
  rate: 1,
  initialBurstSeconds: 3.5,
  ...(hasCatchup ? { catchupRate: 1e9 } : {}),
};
