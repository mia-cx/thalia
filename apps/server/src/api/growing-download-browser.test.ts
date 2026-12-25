import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { createVideoFixture } from "../mediums/video-common/fixtures.ts";
import { probeVideo } from "../mediums/video-common/probe.ts";
import { browser, openPage, type Page, webBuild } from "./browser-testing.ts";

const fixtureSeconds = 60;
const itemId = crypto.randomUUID();
const versionId = crypto.randomUUID();
const video = "document.querySelector('video')";
const spinner = `document.querySelector('[role="status"] .sr-only')?.textContent === 'Loading'`;
const noticeText = `document.querySelector('[role="alert"]')?.innerText ?? ''`;

// The fixture's Matroska cue index sits at its end, so no test starts with it on disk.
describe.skipIf(browser === undefined)("playing a running download", () => {
  let dir: string;
  let server: ReturnType<typeof Bun.serve>;
  let page: Page;
  let base: string;
  let media: Uint8Array;
  let record: Record<string, unknown>;
  /** The download request's body stops here until a test raises it. */
  let limit = 0;
  /** Ends the download early when set. */
  let broken = false;
  let requests: string[] = [];

  /** The file from `from` on, held back at `limit`. */
  function heldBody(from: number) {
    let at = from;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        while (at >= limit && at < media.length && !broken) await Bun.sleep(20);
        if (broken) return controller.close();
        const next = Math.min(at + 65_536, limit, media.length);
        controller.enqueue(media.slice(at, next));
        at = next;
        if (at >= media.length) controller.close();
      },
    });
  }

  beforeAll(async () => {
    if (!existsSync(webBuild))
      throw new Error("Build apps/web before this test.");
    dir = await mkdtemp(join(tmpdir(), "thalia-growing-browser-"));
    const path = join(dir, "film.mkv");
    await createVideoFixture(path, {
      width: 320,
      height: 180,
      frameRate: 25,
      gopSeconds: 2,
      durationSeconds: fixtureSeconds,
      pattern: "testsrc2",
      // Forced, so it shows on its own.
      subtitles: ["srt"],
      subtitleTime: { start: 1, end: 55 },
    });
    media = new Uint8Array(await Bun.file(path).arrayBuffer());
    const probe = await probeVideo(path);
    const streams = probe.streams.map((stream) => ({
      index: stream.index,
      kind: stream.kind,
      codec: stream.codec,
      profile: stream.profile,
      language: stream.language,
      title: stream.title,
      channels: stream.channels,
      width: stream.width,
      height: stream.height,
      hdr: stream.hdr,
      default: stream.disposition.default === true,
      forced: stream.disposition.forced === true,
    }));
    record = {
      itemId,
      versionId,
      title: "Film",
      bytes: media.length,
      container: probe.container,
      streams,
      etag: null,
      subtitles: [],
    };
    // What the player asks the API before it opens a session; the rest fails.
    const answers: Record<string, unknown> = {
      "/api/rpc/setup/status": { complete: true },
      "/api/rpc/me": { user: { id: crypto.randomUUID(), username: "viewer" } },
      "/api/rpc/items/get": {
        id: itemId,
        kind: "movie",
        title: "Film",
        show: null,
        versions: [
          {
            id: versionId,
            label: "Film",
            bytes: media.length,
            durationSeconds: fixtureSeconds,
            playable: true,
            container: probe.container,
            streams,
          },
        ],
      },
      "/api/rpc/playback/getProgress": null,
      "/api/rpc/playback/resume": { positionSeconds: 0 },
    };
    const build = join(webBuild, "..");
    server = Bun.serve({
      port: 0,
      idleTimeout: 0,
      fetch(request) {
        const url = normalize(
          decodeURIComponent(new URL(request.url).pathname),
        );
        if (url.startsWith("/api")) requests.push(url);
        if (url.endsWith(`/versions/${versionId}/download`)) {
          const from = Number(
            /^bytes=(\d+)-/.exec(request.headers.get("range") ?? "")?.[1] ?? 0,
          );
          return new Response(heldBody(from), {
            status: 206,
            headers: {
              "content-range": `bytes ${from}-${media.length - 1}/${media.length}`,
            },
          });
        }
        if (url in answers) return Response.json({ json: answers[url] });
        if (url.startsWith("/api")) return new Response(null, { status: 404 });
        // The build is mounted at /web.
        const asset = url.replace(/^\/web(?=\/)/, "");
        const file = join(build, asset);
        if (asset !== "/" && existsSync(file))
          return new Response(Bun.file(file));
        return new Response(Bun.file(webBuild), {
          headers: { "content-type": "text/html" },
        });
      },
    });
    base = `http://127.0.0.1:${server.port}`;
    page = await openPage();
    await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  }, 180_000);

  afterAll(async () => {
    await page?.close();
    await server?.stop(true);
    await rm(dir, { recursive: true, force: true });
  });

  /** Leaves the first `share` of the file on disk as a paused download, and opens it in the player. */
  async function play(share: number, query: string) {
    const written = Math.floor(media.length * share);
    limit = written;
    broken = false;
    // A page without the app, so no transfer holds the file.
    await page.goto(`${base}/web/_app/version.json`);
    await page.eval(`(async () => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle("downloads", { create: true });
      const save = async (name, data) => {
        const file = await dir.getFileHandle(name, { create: true });
        const writable = await file.createWritable();
        await writable.write(data);
        await writable.close();
      };
      const bytes = Uint8Array.fromBase64
        ? Uint8Array.fromBase64(${JSON.stringify(Buffer.from(media.slice(0, written)).toString("base64"))})
        : Uint8Array.from(atob(${JSON.stringify(Buffer.from(media.slice(0, written)).toString("base64"))}), (c) => c.charCodeAt(0));
      await save(${JSON.stringify(versionId)}, bytes);
      await save("index.json", ${JSON.stringify(JSON.stringify([{ ...record, written, state: "paused" }]))});
    })()`);
    requests = [];
    await page.goto(`${base}/web/play/${itemId}?version=${versionId}${query}`);
    await page.waitFor(`${video}?.readyState >= 2`, 30_000);
    await page.eval(`${video}.play()`);
    await page.waitFor(`${video}.currentTime > 0.5`, 30_000);
  }

  const position = () => page.eval<number>(`${video}.currentTime`);
  const downloads = () =>
    requests.filter((url) => url.endsWith("/download")).length;

  test("plays from disk with no server stream, waits where the bytes run out and goes on when they land", async () => {
    await play(0.15, "");
    await page.waitFor(
      `[...${video}.textTracks].some((track) => track.activeCues?.[0]?.text === "Fixture")`,
      30_000,
    );
    await page.waitFor(spinner, 60_000);
    const held = await position();
    await Bun.sleep(1000);
    expect(await position()).toBe(held);
    expect(await page.eval<boolean>(`${video}.paused`)).toBe(false);
    expect(await page.eval<string>(noticeText)).toBe("");
    limit = media.length;
    await page.waitFor(
      `${video}.currentTime > ${held + 2} && !(${spinner})`,
      30_000,
    );
    // The one download request is all the media the server sent.
    expect(downloads()).toBe(1);
    expect(
      requests.filter((url) => url.startsWith("/api/rpc/playback/plan")),
    ).toEqual([]);
  }, 120_000);

  test("a seek past what is on disk waits there and plays once it lands", async () => {
    await play(0.3, "&offline");
    await page.eval(`${video}.currentTime = 45`);
    await page.waitFor(spinner, 10_000);
    await Bun.sleep(1000);
    expect(await position()).toBe(45);
    limit = media.length;
    await page.waitFor(`${video}.currentTime > 46`, 30_000);
    expect(downloads()).toBe(1);
  }, 120_000);

  test("a download that breaks off says so once playback runs dry, and Try again picks it up", async () => {
    // The test before left off past what is on disk here.
    await play(0.15, "&offline&t=0");
    broken = true;
    await page.waitFor(noticeText, 60_000);
    expect(await page.eval<string>(noticeText)).toContain("Playback stopped");
    const held = await position();
    // Nothing asks the server again until the viewer does.
    expect(downloads()).toBe(1);
    broken = false;
    limit = media.length;
    await page.eval(
      `[...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "Try again").click()`,
    );
    await page.waitFor(`${video}.currentTime > ${held + 1}`, 30_000);
    expect(await page.eval<string>(noticeText)).toBe("");
    expect(downloads()).toBe(2);
  }, 120_000);
});
