import { describe, expect, test } from "bun:test";
import { ServerUnreachable } from "../api.ts";
import { createProgressQueue } from "../offline-progress.ts";
import { downloadReports } from "./reports.ts";

type Server = Parameters<typeof downloadReports>[0]["server"];

/** A download's reports against a server the test takes down and brings back. */
function setup() {
  const calls: [name: string, positionSeconds?: number, completed?: boolean][] =
    [];
  const server = { up: true };
  const answer = (name: string) => async (input: object) => {
    if (!server.up) throw new ServerUnreachable();
    const { positionSeconds, completed } = input as {
      positionSeconds?: number;
      completed?: boolean;
    };
    calls.push([name, positionSeconds, completed]);
    return { sessionId: "session", creditsStartSeconds: 90 };
  };
  const values = new Map<string, string>();
  const queue = createProgressQueue({
    storage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => void values.set(key, value),
    },
    send: async () => {
      throw new ServerUnreachable();
    },
  });
  const playback = {
    open: answer("open"),
    start: answer("start"),
    progress: answer("progress"),
    stop: answer("stop"),
  } as unknown as Server;
  const reports = downloadReports({
    userId: "mia",
    itemId: "arrival",
    versionId: "original",
    queue,
    server: playback,
    lastWord: playback,
  });
  /** How many positions still wait for the server. */
  const queued = () => queue.flush("mia");
  return { calls, server, reports, queued };
}

const at = (positionSeconds: number) => ({ positionSeconds, completed: false });

describe("download reports", () => {
  test("a download played online reports a session, watched from the credits on", async () => {
    const { calls, reports, queued } = setup();
    reports.start(at(0));
    await Bun.sleep(0);
    reports.progress(at(10));
    await Bun.sleep(0);
    await reports.stop(at(95));
    expect(calls).toEqual([
      ["open", undefined, undefined],
      ["start", 0, undefined],
      ["progress", 0, false],
      ["progress", 10, false],
      ["stop", 95, true],
    ]);
    expect(await queued()).toBe(0);
  });

  test("a server that comes back midway gets the session then, and what it missed stays queued until", async () => {
    const { calls, server, reports, queued } = setup();
    server.up = false;
    reports.start(at(0));
    await Bun.sleep(0);
    expect(await queued()).toBe(1);

    server.up = true;
    reports.progress(at(20));
    await Bun.sleep(0);
    expect(calls.map(([name]) => name)).toEqual(["open", "start", "progress"]);
    expect(await queued()).toBe(0);

    server.up = false;
    await reports.stop(at(30));
    expect(await queued()).toBe(1);
  });
});
