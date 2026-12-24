import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import { eq } from "drizzle-orm";
import type { thaliaRouter } from "../api/router.ts";
import { listVersionViews } from "../api/views.ts";
import { setupAdmin } from "../auth/accounts.ts";
import { createApiKey } from "../auth/sessions.ts";
import type { Database } from "../db/client.ts";
import { itemFixtureFields } from "../db/item-fixtures.ts";
import { migrateDatabase } from "../db/migrate.ts";
import {
  files,
  items,
  providerIds,
  settings,
  streams,
  versions,
} from "../db/schema/index.ts";
import { databaseUrl, withDatabase } from "../db/testing.ts";
import { startThalia } from "../index.ts";
import { createJobQueue } from "../jobs/queue.ts";
import { createJobRegistry } from "../jobs/registry.ts";
import { rootsOf } from "../libraries/roots.ts";
import { scanDirectory } from "../libraries/scan.ts";
import { createLibrary } from "../libraries/service.ts";
import { addRoot } from "../libraries/testing.ts";
import {
  createVideoFixture,
  withVideoFixture,
} from "../mediums/video-common/fixtures.ts";
import { setProviderKey } from "../providers/keys.ts";
import { queueSubtitleFetch, registerSubtitleJobs } from "./jobs.ts";
import { openSubtitlesHash } from "./opensubtitles.ts";
import {
  listSubtitles,
  readLanguage,
  readTrackName,
  writeSubtitle,
} from "./store.ts";

const profile = {
  containers: ["mkv"],
  videoCodecs: [{ codec: "h264" }],
  audioCodecs: [{ codec: "aac", maxChannels: 2 }],
  subtitleFormats: ["srt"],
  hdr: ["sdr" as const],
};

const cue = "1\n00:00:00,000 --> 00:00:01,000\nHello.\n";

/** Scans a one-movie library with a real video file and hands its ids to `run`. */
async function withScannedMovie(
  db: Database,
  run: (scanned: {
    adminId: string;
    token: string;
    itemId: string;
    versionId: string;
    root: string;
  }) => Promise<void>,
) {
  await migrateDatabase(db);
  const admin = await setupAdmin(db, { username: "admin", password: "pw" });
  const { token } = await createApiKey(db, admin.id, "player");
  await withVideoFixture(async (root) => {
    await mkdir(join(root, "Movie (2026)"));
    await createVideoFixture(join(root, "Movie (2026)", "Movie.mkv"), {
      width: 320,
      height: 180,
    });
    const library = await createLibrary(db, admin.id, {
      name: "Movies",
      medium: "movies",
      roots: [root],
    });
    const scanned = await scanDirectory(db, library.id, "Movie (2026)");
    const versionId = scanned.versionIds[0];
    if (scanned.itemId === null || versionId === undefined)
      throw new Error("Expected one scanned Item and Version.");
    await run({
      adminId: admin.id,
      token,
      itemId: scanned.itemId,
      versionId,
      root,
    });
  });
}

describe("track names", () => {
  test("read a language and a known format", () => {
    expect(readTrackName("en.srt")).toEqual({ language: "en", format: "srt" });
    expect(readTrackName("pt-br.vtt")).toEqual({
      language: "pt-br",
      format: "vtt",
    });
    expect(readTrackName("en.sub")).toBeNull();
    expect(readTrackName("../x.srt")).toBeNull();
    expect(readTrackName(".srt")).toBeNull();
  });

  test("lowercase languages and refuse what cannot name a file", () => {
    expect(readLanguage("PT-BR")).toBe("pt-br");
    expect(readLanguage("en/..")).toBeNull();
    expect(readLanguage("")).toBeNull();
  });
});

describe("openSubtitlesHash", () => {
  test("adds the size and the little-endian words of the first and last 64 KiB", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thalia-hash-"));
    try {
      const bytes = new Uint8Array(3 * 64 * 1024);
      const view = new DataView(bytes.buffer);
      view.setBigUint64(0, 1n, true);
      // The middle 64 KiB is never read.
      view.setBigUint64(64 * 1024, 0xffn, true);
      view.setBigUint64(bytes.length - 8, 0xffffffffffffffffn, true);
      await Bun.write(join(dir, "a.mkv"), bytes);
      // 196608 + 1 + (2^64 - 1) wraps to 196608.
      expect(await openSubtitlesHash(join(dir, "a.mkv"))).toBe(
        "0000000000030000",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!databaseUrl)("OpenSubtitles", () => {
  test("fetches the best match per language for a fixture, and the plan lists it", () =>
    withDatabase((db, url) =>
      withScannedMovie(db, async ({ adminId, token, itemId, versionId }) => {
        await setProviderKey(db, adminId, "opensubtitles", "os-key");
        await db.insert(settings).values({
          key: "metadata",
          value: { subtitleLanguages: ["nl", "en"] },
        });
        await db
          .insert(providerIds)
          .values({ itemId, provider: "imdb", value: "tt0078748" });
        // Foreign dialogue does not satisfy the configured full English track.
        await writeSubtitle(
          db,
          itemId,
          { language: "en", format: "srt", forced: true },
          cue,
        );

        const calls: { url: string; headers: Headers; body: string }[] = [];
        const api = (async (input: string | URL, init?: RequestInit) => {
          const href = String(input);
          calls.push({
            url: href,
            headers: new Headers(init?.headers),
            body: typeof init?.body === "string" ? init.body : "",
          });
          const { pathname, searchParams } = new URL(href);
          const language = searchParams.get("languages");
          const page = searchParams.get("page") ?? "1";
          if (pathname === "/api/v1/subtitles" && language === "nl")
            return Response.json({
              data: [
                // A split release holds half the dialogue per file.
                result("nl", 15, {
                  moviehash_match: true,
                  files: [{ file_id: 15 }, { file_id: 16 }],
                }),
                result("nl", 11, { moviehash_match: true, download_count: 5 }),
                result("nl", 12, { download_count: 90_000 }),
              ],
            });
          // English page one holds nothing usable; page two has a full track.
          if (pathname === "/api/v1/subtitles" && language === "en")
            return Response.json({
              total_pages: 2,
              data:
                page === "1"
                  ? [
                      result("en", 13, { machine_translated: true }),
                      result("en", 14, { foreign_parts_only: true }),
                    ]
                  : [result("en", 17, {})],
            });
          if (pathname === "/api/v1/download") {
            const { file_id } = JSON.parse(String(init?.body));
            return Response.json({
              link: `https://dl.example/abc/${file_id}.srt`,
              file_name: `${file_id}.srt`,
            });
          }
          if (href.startsWith("https://dl.example/abc/"))
            return new Response(cue);
          return new Response(null, { status: 404 });
        }) as typeof fetch;

        await queueSubtitleFetch(db, { id: itemId, kind: "movie" });
        const registry = createJobRegistry();
        registerSubtitleJobs(db, registry, api);
        const job = await createJobQueue(db).claim(["subtitle-fetch"]);
        if (job === undefined) throw new Error("No subtitle-fetch job queued.");
        await registry.run(job);

        const [search, ...rest] = calls;
        expect(
          rest.map(({ url, body }) => {
            const { pathname, searchParams } = new URL(url);
            return pathname === "/api/v1/subtitles"
              ? `search ${searchParams.get("languages")} ${searchParams.get("page") ?? 1}`
              : pathname === "/api/v1/download"
                ? `download ${JSON.parse(body).file_id}`
                : url;
          }),
        ).toEqual([
          "search en 1",
          "search en 2",
          "download 11",
          "https://dl.example/abc/11.srt",
          "download 17",
          "https://dl.example/abc/17.srt",
        ]);
        const query = new URL(search?.url ?? "").searchParams;
        expect([...query.keys()]).toEqual([
          "imdb_id",
          "languages",
          "moviehash",
          "query",
          "type",
          "year",
        ]);
        expect(Object.fromEntries(query)).toMatchObject({
          imdb_id: "78748",
          languages: "nl",
          moviehash: expect.stringMatching(/^[0-9a-f]{16}$/),
          query: "movie",
          type: "movie",
          year: "2026",
        });
        expect(search?.headers.get("api-key")).toBe("os-key");
        expect(search?.headers.get("user-agent")).toStartWith("Thalia");
        expect(await listSubtitles(db, itemId)).toEqual([
          { language: "en", format: "srt", forced: true },
          { language: "en", format: "srt" },
          { language: "nl", format: "srt" },
        ]);

        const server = await startThalia("api", { databaseUrl: url, port: 0 });
        try {
          const client = createORPCClient<RouterClient<typeof thaliaRouter>>(
            new RPCLink({
              url: `http://127.0.0.1:${server.apiServer?.port}/api/rpc`,
              headers: { authorization: `Bearer ${token}` },
            }),
          );
          const planned = await client.playback.plan({
            itemId,
            versionId,
            profile,
          });
          expect(planned.subtitles).toEqual([
            {
              language: "en",
              format: "srt",
              url: `/api/subtitles/${itemId}/en.forced.srt`,
            },
            {
              language: "en",
              format: "srt",
              url: `/api/subtitles/${itemId}/en.srt`,
            },
            {
              language: "nl",
              format: "srt",
              url: `/api/subtitles/${itemId}/nl.srt`,
            },
          ]);
        } finally {
          await server.stop();
        }
      }),
    ));
});

function result(
  language: string,
  fileId: number,
  attributes: Record<string, unknown>,
) {
  return {
    id: String(fileId),
    type: "subtitle",
    attributes: { language, files: [{ file_id: fileId }], ...attributes },
  };
}

describe.skipIf(!databaseUrl)("stored subtitle tracks", () => {
  test("a stored track shows in the play plan and is served to a viewer", () =>
    withDatabase((db, url) =>
      withScannedMovie(db, async ({ token, itemId, versionId, root }) => {
        await writeSubtitle(db, itemId, { language: "nl", format: "srt" }, cue);
        expect(await listSubtitles(db, itemId)).toEqual([
          { language: "nl", format: "srt" },
        ]);
        expect(
          await Bun.file(
            join(root, "Movie (2026)/.thalia/subtitles", `${itemId}.nl.srt`),
          ).text(),
        ).toBe(cue);

        const server = await startThalia("api", { databaseUrl: url, port: 0 });
        try {
          const base = `http://127.0.0.1:${server.apiServer?.port}`;
          const client = createORPCClient<RouterClient<typeof thaliaRouter>>(
            new RPCLink({
              url: `${base}/api/rpc`,
              headers: { authorization: `Bearer ${token}` },
            }),
          );
          const planned = await client.playback.plan({
            itemId,
            versionId,
            profile,
          });
          const url = `/api/subtitles/${itemId}/nl.srt`;
          expect(planned.subtitles).toEqual([
            { language: "nl", format: "srt", url },
          ]);
          // A download saves the same tracks, so the detail lists them too.
          expect((await client.items.get({ id: itemId })).subtitles).toEqual([
            {
              language: "nl",
              format: "srt",
              forced: false,
              hearingImpaired: false,
              url,
            },
          ]);

          const served = await fetch(`${base}${url}`, {
            headers: { authorization: `Bearer ${token}` },
          });
          expect(served.status).toBe(200);
          expect(served.headers.get("content-type")).toBe(
            "application/x-subrip; charset=utf-8",
          );
          expect(await served.text()).toBe(cue);
          expect((await fetch(`${base}${url}`)).status).toBe(401);
          expect(
            (
              await fetch(`${base}/api/subtitles/${itemId}/de.srt`, {
                headers: { authorization: `Bearer ${token}` },
              })
            ).status,
          ).toBe(404);
        } finally {
          await server.stop();
        }
      }),
    ));

  test.skipIf(process.getuid?.() === 0)(
    "an unsearchable root does not hide tracks in the readable one",
    () =>
      withDatabase((db) =>
        withScannedMovie(db, async ({ itemId }) => {
          const [item] = await db
            .select({ libraryId: itemFixtureFields.libraryId })
            .from(items);
          if (!item || item.libraryId === null)
            throw new Error("Item missing.");
          const extra = await mkdtemp(join(tmpdir(), "thalia-sub-extra-"));
          await addRoot(db, item.libraryId, extra);
          await writeSubtitle(
            db,
            itemId,
            { language: "en", format: "srt" },
            cue,
          );
          try {
            await chmod(extra, 0o000);
            expect(await listSubtitles(db, itemId)).toEqual([
              { language: "en", format: "srt" },
            ]);
          } finally {
            await chmod(extra, 0o755);
            await rm(extra, { recursive: true, force: true });
          }
        }),
      ),
  );

  test("a stored track keeps one index across Versions with different embedded Streams", () =>
    withDatabase((db) =>
      withScannedMovie(db, async ({ adminId, itemId }) => {
        await writeSubtitle(db, itemId, { language: "en", format: "srt" }, cue);
        const [item] = await db
          .select({ libraryId: itemFixtureFields.libraryId })
          .from(items)
          .where(eq(items.id, itemId));
        if (!item || item.libraryId === null) throw new Error("Item missing.");
        const [home] = await rootsOf(db, item.libraryId);
        if (!home) throw new Error("Library has no root.");
        const [second] = await db
          .insert(versions)
          .values({
            itemId,
            itemKind: "movie",
            libraryId: item.libraryId,
            label: "720p",
            format: "video",
            bytes: 1n,
          })
          .returning();
        if (!second) throw new Error("Version insert returned no row.");
        const [file] = await db
          .insert(files)
          .values({
            versionId: second.id,
            itemId,
            libraryId: item.libraryId,
            rootId: home.id,
            path: "Movie (2026)/Movie.720p.mkv",
            order: 0,
            bytes: 1n,
            modifiedAt: new Date(),
            container: "mkv",
          })
          .returning();
        if (!file) throw new Error("File insert returned no row.");
        // The second Version carries one more embedded Stream than the first.
        await db.insert(streams).values(
          [0, 1, 2].map((index) => ({
            versionId: second.id,
            fileId: file.id,
            index,
            kind: (index === 0 ? "video" : "audio") as "video" | "audio",
            codec: index === 0 ? "h264" : "aac",
          })),
        );
        const listed = await listVersionViews(db, adminId, itemId);
        expect(listed).toHaveLength(2);
        const indexes = listed.map(
          (version) => version.externalSubtitles[0]?.index,
        );
        // Deletion resolves an advertised index against the first Version, so
        // every Version must advertise the same one, past all embedded Streams.
        expect(indexes[0]).toBe(indexes[1]);
        expect(indexes[0]).toBe(
          Math.max(...listed.flatMap((v) => v.streams.map((s) => s.index))) + 1,
        );
      }),
    ));
});
