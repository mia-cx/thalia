import { describe, expect, test } from "bun:test";
import {
  appendFile,
  mkdir,
  mkdtemp,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, isNull, sql } from "drizzle-orm";
import { setupAdmin } from "../auth/accounts.ts";
import { AuthError } from "../auth/errors.ts";
import type { Database } from "../db/client.ts";
import { itemFixtureFields } from "../db/item-fixtures.ts";
import { migrateDatabase } from "../db/migrate.ts";
import {
  events,
  files,
  itemAncestors,
  items,
  jobs,
  libraries,
  probeCache,
  progress,
  providerIds,
  scanFailures,
  segmentTimelines,
  versions,
} from "../db/schema/index.ts";
import { databaseUrl, withDatabase } from "../db/testing.ts";
import { createJobQueue, listJobs } from "../jobs/queue.ts";
import { createJobRegistry } from "../jobs/registry.ts";
import { startJobWorker } from "../jobs/worker.ts";
import { createVideoFixture } from "../mediums/video-common/fixtures.ts";
import { createKeyframeFixture } from "../mediums/video-common/keyframe-fixtures.ts";
import { readKeyframeIndex } from "../mediums/video-common/keyframes.ts";
import { probeVideo } from "../mediums/video-common/probe.ts";
import { twoRungPolicy } from "../stored/testing.ts";
import {
  libraryConcurrencyKey,
  registerLibraryJobs,
  runScanJob,
} from "./jobs.ts";
import {
  keyframesConcurrencyKey,
  runKeyframeIndexJob,
} from "./keyframe-index.ts";
import type { RootedPath } from "./roots.ts";
import { libraryScanSource, scanDirectory, scanShowDirectory } from "./scan.ts";
import { enqueueScan } from "./scan-payload.ts";
import { addRoot, insertLibraries } from "./testing.ts";
import { MissingLibraryPathError } from "./walker.ts";

/** An ffprobe plus index read, like a watcher-reported probe carries. */
const probeWithIndex = async (path: string) => ({
  ...(await probeVideo(path)),
  keyframesSeconds: (await readKeyframeIndex(path)).keyframesSeconds,
});

async function withTempRoot<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "thalia-library-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function insertLibrary(
  db: Database,
  name: string,
  rootPath: string,
  medium: "movies" | "shows" = "movies",
) {
  const [library] = await insertLibraries(db, { name, medium, rootPath });
  if (!library) throw new Error("Library insert returned no row.");
  return library;
}

async function waitForJobState(db: Database, id: string, state: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const job = (await listJobs(db)).find((row) => row.id === id);
    if (job?.state === state) return job;
    await Bun.sleep(10);
  }
  throw new Error(`Job ${id} did not reach state ${state}.`);
}

async function expectHandlerError(
  promise: Promise<unknown>,
  code: AuthError["code"],
): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AuthError);
    expect((error as AuthError).code).toBe(code);
    return;
  }
  throw new Error(`Expected AuthError ${code}.`);
}

describe.skipIf(!databaseUrl)("library scan jobs", () => {
  for (const medium of ["movies", "shows"] as const) {
    for (const assertion of [
      "none",
      "running",
      "follow-up",
      "during-write",
    ] as const) {
      test(`${medium}: a queued rename preserves identity and ${assertion} provider assertions during reconciliation`, () =>
        withDatabase((db) =>
          withTempRoot(async (root) => {
            const scan =
              medium === "movies" ? scanDirectory : scanShowDirectory;
            const before =
              medium === "movies" ? "Alien (1979).mkv" : "Alien S01E01.mkv";
            const after =
              medium === "movies" ? "Renamed (2026).mkv" : "Renamed S01E01.mkv";
            const neighbour =
              medium === "movies" ? "Heat (1995).mkv" : "Heat S01E01.mkv";
            const deleted =
              medium === "movies" ? "Deleted (2020).mkv" : "Deleted S01E01.mkv";
            for (const path of [before, neighbour, deleted])
              await createVideoFixture(join(root, path));
            const library = await insertLibrary(db, medium, root, medium);
            await scan(db, library.id, ".");
            const fileRows = await db.select().from(files);
            const original = fileRows.find((file) => file.path === before);
            const removed = fileRows.find((file) => file.path === deleted);
            const other = fileRows.find((file) => file.path === neighbour);
            if (!original || !removed || !other)
              throw new Error("Fixture Files missing.");
            const removedAncestors = new Set(
              (
                await db
                  .select()
                  .from(itemAncestors)
                  .where(eq(itemAncestors.descendantId, removed.itemId))
              ).map((row) => row.ancestorId),
            );
            const [rootItem] = await db
              .select({ id: items.id })
              .from(items)
              .innerJoin(itemAncestors, eq(itemAncestors.ancestorId, items.id))
              .where(
                and(
                  eq(itemAncestors.descendantId, original.itemId),
                  isNull(items.parentId),
                ),
              );
            if (!rootItem) throw new Error("Fixture root Item missing.");
            const itemIdsBefore = (
              await db.select(itemFixtureFields).from(items)
            )
              .filter((item) => !removedAncestors.has(item.id))
              .map((item) => item.id)
              .sort();
            const admin = await setupAdmin(db, {
              username: "admin",
              password: "admin-pass",
            });
            await db.insert(progress).values({
              userId: admin.id,
              itemId: original.itemId,
              versionId: original.versionId,
              format: "video",
              positionSeconds: 33,
              playCount: 2,
            });
            const progressBefore = await db.select().from(progress);
            const assertedIds: Record<string, string> =
              medium === "movies" ? { tmdb: "348" } : { tvdb: "123" };
            const queue = createJobQueue(db);
            const options = {
              concurrencyKey: libraryConcurrencyKey(library.id),
            };
            const earlierAssertion =
              assertion === "running" || assertion === "during-write";
            await enqueueScan(
              queue,
              {
                type: "scan",
                libraryId: library.id,
                path: ".",
                reconcileMissing: true,
                changes: earlierAssertion
                  ? [
                      {
                        kind: "add",
                        rootId: library.rootId,
                        path: before,
                        providerIds: assertedIds,
                      },
                    ]
                  : [],
              },
              { ...options, priority: 1 },
            );
            const running = await queue.claim(["scan"]);
            if (running?.payload.type !== "scan")
              throw new Error("Scan not claimed.");
            const base = await libraryScanSource(db, library);
            // The assertion race renames before the walk, after the claim
            // fixed its input. The other cases rename after the held walk.
            if (earlierAssertion)
              await rename(join(root, before), join(root, after));
            await rm(join(root, deleted));
            const walked = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            let submitted = false;
            const queueFollowup = async () => {
              const followup = await enqueueScan(
                queue,
                {
                  type: "scan",
                  libraryId: library.id,
                  path: ".",
                  reconcileMissing: true,
                  changes: [
                    {
                      kind: "move",
                      rootId: library.rootId,
                      path: after,
                      previousPath: before,
                      providerIds: assertion === "follow-up" ? assertedIds : {},
                    },
                  ],
                },
                options,
              );
              expect(followup.id).not.toBe(running.id);
            };
            const scanning = runScanJob(db, running.payload, running, {
              ...base,
              verify: async (file) => {
                await base.verify(file);
                if (assertion !== "during-write" || submitted) return;
                submitted = true;
                await queueFollowup();
              },
              walk: async (path, recursive) => {
                const snapshot = await base.walk(path, recursive);
                walked.resolve();
                await release.promise;
                return snapshot;
              },
            });
            try {
              await walked.promise;
              if (!earlierAssertion)
                await rename(join(root, before), join(root, after));
              if (assertion !== "during-write") await queueFollowup();
            } finally {
              release.resolve();
            }
            if (earlierAssertion) {
              await scanning;
              await queue.complete(running);
            } else {
              // Lock-time verification rejects the stale walk. Reclaim its
              // retry immediately, without sleeping through the queue delay.
              const error: unknown = await scanning.catch(
                (error: unknown) => error,
              );
              expect(error).toBeInstanceOf(MissingLibraryPathError);
              await queue.fail(running, error);
              await db
                .update(jobs)
                .set({ runAfter: new Date(0) })
                .where(eq(jobs.id, running.id));
              const retry = await queue.claim(["scan"]);
              expect(retry?.id).toBe(running.id);
              if (retry?.payload.type !== "scan")
                throw new Error("Retry not claimed.");
              await runScanJob(db, retry.payload, retry);
              await queue.complete(retry);
            }
            // Retain only the queued move's source; genuine deletions still go.
            expect(
              await db.select().from(files).where(eq(files.id, original.id)),
            ).toHaveLength(1);
            expect(
              await db.select().from(files).where(eq(files.id, removed.id)),
            ).toEqual([]);
            const followup = await queue.claim(["scan"]);
            if (followup?.payload.type !== "scan")
              throw new Error("Follow-up not claimed.");
            await runScanJob(db, followup.payload, followup);
            await queue.complete(followup);
            expect(
              await db.select().from(files).where(eq(files.path, after)),
            ).toMatchObject([
              {
                id: original.id,
                itemId: original.itemId,
                versionId: original.versionId,
              },
            ]);
            expect(
              await db
                .select()
                .from(versions)
                .where(eq(versions.id, original.versionId)),
            ).toHaveLength(1);
            expect(await db.select().from(progress)).toEqual(progressBefore);
            expect(
              (await db.select(itemFixtureFields).from(items))
                .map((item) => item.id)
                .sort(),
            ).toEqual(itemIdsBefore);
            expect(
              await db.select().from(files).where(eq(files.id, other.id)),
            ).toHaveLength(1);
            if (assertion !== "none") {
              expect(await db.select().from(providerIds)).toMatchObject([
                {
                  itemId: rootItem.id,
                  provider: medium === "movies" ? "tmdb" : "tvdb",
                  value: medium === "movies" ? "348" : "123",
                  metadataDerived: false,
                },
              ]);
              expect(await db.select().from(providerIds)).toHaveLength(1);
            }
            expect(
              (await listJobs(db, { type: "scan" })).map((job) => job.state),
            ).toEqual(["completed", "completed"]);
          }),
        ));
    }
  }

  test("a full scan cleans up a vanished folder represented only by failures", () =>
    withDatabase((db) =>
      withTempRoot(async (root) => {
        const folder = "Movie (2020)";
        await mkdir(join(root, folder));
        await writeFile(join(root, folder, "Movie.mkv"), "");
        const library = await insertLibrary(db, "Movies", root);
        await scanDirectory(db, library.id, folder);
        expect(await db.select().from(scanFailures)).toHaveLength(1);
        expect(await db.select(itemFixtureFields).from(items)).toEqual([]);
        await rm(join(root, folder), { recursive: true });
        const queue = createJobQueue(db);
        const registry = createJobRegistry();
        registerLibraryJobs(db, registry);
        await queue.enqueue({ type: "scan", libraryId: library.id, path: "." });
        const job = await queue.claim(["scan"]);
        if (!job) throw new Error("Fixture job missing.");
        await registry.run(job);
        await queue.complete(job);
        const cleanup = await queue.claim(["scan"]);
        expect(cleanup?.payload).toMatchObject({
          path: folder,
          reconcileMissing: true,
        });
        if (!cleanup) throw new Error("Cleanup job missing.");
        await registry.run(cleanup);
        await queue.complete(cleanup);
        expect(await db.select().from(scanFailures)).toEqual([]);
      }),
    ));

  test("an unscoped dot scan reconciles folders and loose files in every root", () =>
    withDatabase(async (db) => {
      await withTempRoot(async (first) =>
        withTempRoot(async (second) => {
          const library = await insertLibrary(db, "Movies", first);
          await addRoot(db, library.id, second);
          for (const [root, path] of [
            [first, "Alien (1979)/Alien.mkv"],
            [second, "Heat (1995)/Heat.mkv"],
            [second, "Loose (2000).mkv"],
          ] as const) {
            await mkdir(join(root, path, ".."), { recursive: true });
            await createVideoFixture(join(root, path));
          }
          const queue = createJobQueue(db);
          const registry = createJobRegistry();
          registerLibraryJobs(db, registry);
          const parent = await queue.enqueue(
            {
              type: "scan",
              libraryId: library.id,
              path: ".",
              reconcileMissing: true,
            },
            { concurrencyKey: libraryConcurrencyKey(library.id) },
          );
          for (;;) {
            const job = await queue.claim(["scan"]);
            if (!job) break;
            await registry.run(job);
            await queue.complete(job);
          }
          expect(
            (await db.select(itemFixtureFields).from(items))
              .map((item) => item.canonicalFolder)
              .sort(),
          ).toEqual([".", "Alien (1979)", "Heat (1995)"]);
          const scans = await listJobs(db, { type: "scan" });
          expect(scans).toHaveLength(4);
          expect(
            scans
              .filter((job) => job.id !== parent.id)
              .every(
                (job) =>
                  job.payload.type === "scan" &&
                  job.payload.runId === parent.id,
              ),
          ).toBe(true);
        }),
      );
    }));

  test("a root job fans out directory scans serialized per library", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (rootA) =>
        withTempRoot(async (rootB) => {
          for (const folder of ["Alien (1979)", "Blade Runner (1982)"]) {
            await mkdir(join(rootA, folder), { recursive: true });
            await writeFile(join(rootA, folder, "movie.mkv"), "dummy");
          }
          await mkdir(join(rootA, "extras"), { recursive: true });
          await writeFile(join(rootA, "extras", "tempting.mkv"), "dummy");
          const libraryA = await insertLibrary(db, "Movies", rootA);
          const libraryB = await insertLibrary(db, "Other", rootB);
          const queue = createJobQueue(db);
          const registry = createJobRegistry();
          registerLibraryJobs(db, registry);

          const rootJob = await queue.enqueue(
            { type: "scan", libraryId: libraryA.id, path: "." },
            { concurrencyKey: libraryConcurrencyKey(libraryA.id) },
          );
          const claimed = await queue.claim();
          expect(claimed?.id).toBe(rootJob.id);
          await registry.run(claimed ?? rootJob);

          const fanned = await listJobs(db, { state: "queued" });
          expect(fanned.map((job) => job.payload)).toEqual([
            {
              type: "scan",
              libraryId: libraryA.id,
              path: "Blade Runner (1982)",
              reconcileMissing: true,
              runId: rootJob.id,
            },
            {
              type: "scan",
              libraryId: libraryA.id,
              path: "Alien (1979)",
              reconcileMissing: true,
              runId: rootJob.id,
            },
          ]);
          for (const job of fanned) {
            expect(job.concurrencyKey).toBe(libraryConcurrencyKey(libraryA.id));
          }

          expect(await queue.claim()).toBeUndefined();

          const rootJobB = await queue.enqueue(
            { type: "scan", libraryId: libraryB.id, path: "." },
            { concurrencyKey: libraryConcurrencyKey(libraryB.id) },
          );
          const claimedB = await queue.claim();
          expect(claimedB?.id).toBe(rootJobB.id);

          await queue.complete(claimed ?? rootJob);
          const first = await queue.claim();
          expect(first?.payload).toEqual({
            type: "scan",
            libraryId: libraryA.id,
            path: "Alien (1979)",
            reconcileMissing: true,
            runId: rootJob.id,
          });
          expect(await queue.claim()).toBeUndefined();
          await queue.complete(first ?? rootJob);
          const second = await queue.claim();
          expect(second?.payload).toEqual({
            type: "scan",
            libraryId: libraryA.id,
            path: "Blade Runner (1982)",
            reconcileMissing: true,
            runId: rootJob.id,
          });
        }),
      );
    }));

  test("rolls back partial fan-out before retrying a root scan", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        for (const folder of ["Alien (1979)", "Blade Runner (1982)"]) {
          await mkdir(join(root, folder));
          await writeFile(join(root, folder, "movie.mkv"), "dummy");
        }
        const library = await insertLibrary(db, "Movies", root);
        const queue = createJobQueue(db);
        const registry = createJobRegistry();
        registerLibraryJobs(db, registry);
        const rootJob = await queue.enqueue(
          { type: "scan", libraryId: library.id, path: "." },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        const claimed = await queue.claim();
        if (!claimed) throw new Error("Root job was not claimed.");
        await db.execute(
          sql`alter table jobs add constraint reject_second_directory check (payload ->> 'path' is distinct from 'Blade Runner (1982)')`,
        );
        await expect(registry.run(claimed)).rejects.toThrow();
        expect(await listJobs(db, { state: "queued" })).toHaveLength(0);
        await db.execute(
          sql`alter table jobs drop constraint reject_second_directory`,
        );
        await registry.run(claimed);
        const children = await listJobs(db, { state: "queued" });
        expect(children.map((job) => job.payload)).toEqual([
          {
            type: "scan",
            libraryId: library.id,
            path: "Blade Runner (1982)",
            reconcileMissing: true,
            runId: rootJob.id,
          },
          {
            type: "scan",
            libraryId: library.id,
            path: "Alien (1979)",
            reconcileMissing: true,
            runId: rootJob.id,
          },
        ]);
        expect(
          children.every(
            (job) => job.concurrencyKey === libraryConcurrencyKey(library.id),
          ),
        ).toBe(true);
      });
    }));

  test("a directory scan enqueues one provider-fetch job for its Item", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const folder = "Alien (1979) {tmdb-348}";
        await mkdir(join(root, folder));
        await createVideoFixture(join(root, folder, "Alien.mkv"));
        const library = await insertLibrary(db, "Movies", root);
        const queue = createJobQueue(db);
        const registry = createJobRegistry();
        registerLibraryJobs(db, registry);
        await queue.enqueue(
          { type: "scan", libraryId: library.id, path: folder },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        const claimed = await queue.claim();
        if (!claimed) throw new Error("Scan job was not claimed.");
        await registry.run(claimed);
        const [item] = await db.select(itemFixtureFields).from(items);
        if (!item) throw new Error("Scanned item missing.");
        const queued = await listJobs(db, { state: "queued" });
        expect(queued.map((job) => job.payload)).toEqual([
          { type: "provider-fetch", itemId: item.id },
          {
            type: "keyframe-index",
            libraryId: library.id,
            rootId: library.rootId,
            path: `${folder}/Alien.mkv`,
          },
        ]);
        expect(queued[0]?.concurrencyKey).toBe(`provider:${item.id}`);
        expect(await db.select().from(events)).toMatchObject([
          { kind: "library.changed" },
        ]);
      });
    }));

  test("an unchanged rescan of a matched Item enqueues no provider-fetch job", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const folder = "Alien (1979) {tmdb-348}";
        await mkdir(join(root, folder));
        await createVideoFixture(join(root, folder, "Alien.mkv"));
        const library = await insertLibrary(db, "Movies", root);
        const queue = createJobQueue(db);
        const registry = createJobRegistry();
        registerLibraryJobs(db, registry);
        await queue.enqueue(
          { type: "scan", libraryId: library.id, path: folder },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        const first = await queue.claim();
        if (!first) throw new Error("Scan job was not claimed.");
        await registry.run(first);
        await queue.complete(first);
        const [item] = await db.select(itemFixtureFields).from(items);
        if (!item) throw new Error("Scanned item missing.");
        await db
          .update(items)
          .set({ metadataState: "matched" })
          .where(eq(items.id, item.id));
        // The first scan's provider-fetch job stays queued; drain it so the
        // rescan result is observable.
        const drained = await queue.claim(["provider-fetch"]);
        if (!drained) throw new Error("provider-fetch was not enqueued.");
        await queue.complete(drained);
        await queue.enqueue(
          { type: "scan", libraryId: library.id, path: folder },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        const claimed = await queue.claim(["scan"]);
        if (!claimed) throw new Error("Rescan job was not claimed.");
        await registry.run(claimed);
        const [rescanned] = await db.select(itemFixtureFields).from(items);
        expect(rescanned?.metadataState).toBe("matched");
        expect(
          (await listJobs(db, { state: "queued" })).map((job) => job.payload),
        ).toEqual([
          {
            type: "keyframe-index",
            libraryId: library.id,
            rootId: library.rootId,
            path: `${folder}/Alien.mkv`,
          },
        ]);
      });
    }));

  test("a pending rescan behind a running fetch enqueues one successor", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const oldFolder = "Alien (1979) {tmdb-550}";
        await mkdir(join(root, oldFolder));
        const oldPath = `${oldFolder}/Alien.mkv`;
        await createVideoFixture(join(root, oldPath));
        const library = await insertLibrary(db, "Movies", root);
        const queue = createJobQueue(db);
        const registry = createJobRegistry();
        registerLibraryJobs(db, registry);
        await queue.enqueue(
          { type: "scan", libraryId: library.id, path: oldFolder },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        const first = await queue.claim();
        if (!first) throw new Error("Scan job was not claimed.");
        await registry.run(first);
        await queue.complete(first);
        const [item] = await db.select(itemFixtureFields).from(items);
        if (!item) throw new Error("Scanned item missing.");
        // Claim the fetch but never finish it: it stays running.
        const running = await queue.claim(["provider-fetch"]);
        if (!running) throw new Error("Fetch job was not claimed.");

        await queue.enqueue(
          {
            type: "scan",
            libraryId: library.id,
            path: oldFolder,
            changes: [
              {
                kind: "add",
                rootId: library.rootId,
                path: oldPath,
                providerIds: { tmdb: "551" },
              },
            ],
          },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        const second = await queue.claim(["scan"]);
        if (!second) throw new Error("Rescan job was not claimed.");
        await registry.run(second);
        await queue.complete(second);
        // The changed provider id marks the Item pending, and the running
        // fetch cannot suppress the queued successor.
        expect(
          (await listJobs(db, { state: "queued" })).map((job) => job.payload),
        ).toEqual([
          { type: "provider-fetch", itemId: item.id },
          {
            type: "keyframe-index",
            libraryId: library.id,
            rootId: library.rootId,
            path: `${oldFolder}/Alien.mkv`,
          },
        ]);

        // A further pending scan coalesces onto the queued successor.
        await queue.enqueue(
          { type: "scan", libraryId: library.id, path: oldFolder },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        const third = await queue.claim(["scan"]);
        if (!third) throw new Error("Second rescan job was not claimed.");
        await registry.run(third);
        expect(
          (await listJobs(db, { state: "queued" })).map((job) => job.payload),
        ).toEqual([
          { type: "provider-fetch", itemId: item.id },
          {
            type: "keyframe-index",
            libraryId: library.id,
            rootId: library.rootId,
            path: `${oldFolder}/Alien.mkv`,
          },
        ]);
      });
    }));

  test("a pending rescan does not duplicate a queued provider-fetch job", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const folder = "Alien (1979) {tmdb-348}";
        await mkdir(join(root, folder));
        await createVideoFixture(join(root, folder, "Alien.mkv"));
        const library = await insertLibrary(db, "Movies", root);
        const queue = createJobQueue(db);
        const registry = createJobRegistry();
        registerLibraryJobs(db, registry);
        await queue.enqueue(
          { type: "scan", libraryId: library.id, path: folder },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        const first = await queue.claim();
        if (!first) throw new Error("Scan job was not claimed.");
        await registry.run(first);
        await queue.complete(first);
        const [item] = await db.select(itemFixtureFields).from(items);
        if (!item) throw new Error("Scanned item missing.");
        // The Item stays pending while its provider-fetch remains queued.
        await queue.enqueue(
          { type: "scan", libraryId: library.id, path: folder },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        const claimed = await queue.claim(["scan"]);
        if (!claimed) throw new Error("Rescan job was not claimed.");
        await registry.run(claimed);
        const queued = await listJobs(db, { state: "queued" });
        expect(queued.map((job) => job.payload)).toEqual([
          { type: "provider-fetch", itemId: item.id },
          {
            type: "keyframe-index",
            libraryId: library.id,
            rootId: library.rootId,
            path: `${folder}/Alien.mkv`,
          },
        ]);
      });
    }));

  test("a changed provider id marks the Item pending and enqueues a refresh", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const folder = "Alien (1979) {tmdb-348}";
        const filePath = `${folder}/Alien.mkv`;
        await mkdir(join(root, folder));
        await createVideoFixture(join(root, filePath));
        const library = await insertLibrary(db, "Movies", root);
        const queue = createJobQueue(db);
        const registry = createJobRegistry();
        registerLibraryJobs(db, registry);
        await queue.enqueue(
          { type: "scan", libraryId: library.id, path: folder },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        const first = await queue.claim();
        if (!first) throw new Error("Scan job was not claimed.");
        await registry.run(first);
        await queue.complete(first);
        const [item] = await db.select(itemFixtureFields).from(items);
        if (!item) throw new Error("Scanned item missing.");
        await db
          .update(items)
          .set({ metadataState: "matched" })
          .where(eq(items.id, item.id));
        const drained = await queue.claim(["provider-fetch"]);
        if (!drained) throw new Error("provider-fetch was not enqueued.");
        await queue.complete(drained);
        await queue.enqueue(
          {
            type: "scan",
            libraryId: library.id,
            path: folder,
            changes: [
              {
                kind: "add",
                rootId: library.rootId,
                path: filePath,
                providerIds: { tmdb: "999" },
              },
            ],
          },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        const claimed = await queue.claim(["scan"]);
        if (!claimed) throw new Error("Rescan job was not claimed.");
        await registry.run(claimed);
        const [rescanned] = await db.select(itemFixtureFields).from(items);
        expect(rescanned?.metadataState).toBe("pending");
        const queued = await listJobs(db, { state: "queued" });
        expect(queued.map((job) => job.payload)).toEqual([
          { type: "provider-fetch", itemId: item.id },
          {
            type: "keyframe-index",
            libraryId: library.id,
            rootId: library.rootId,
            path: filePath,
          },
        ]);
      });
    }));

  test("provider-fetch jobs on one item claim one at a time", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      const queue = createJobQueue(db);
      const itemId = Bun.randomUUIDv7();
      const key = `provider:${itemId}`;
      const first = await queue.enqueue(
        { type: "provider-fetch", itemId },
        { concurrencyKey: key },
      );
      const second = await queue.enqueue(
        { type: "provider-fetch", itemId },
        { concurrencyKey: key },
      );
      const claimed = await queue.claim(["provider-fetch"]);
      expect(claimed?.id).toBe(first.id);
      expect(await queue.claim(["provider-fetch"])).toBeUndefined();
      await queue.complete(claimed ?? first);
      const next = await queue.claim(["provider-fetch"]);
      expect(next?.id).toBe(second.id);
    }));

  test("an empty directory scan enqueues no provider-fetch job", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        await mkdir(join(root, "empty"));
        const library = await insertLibrary(db, "Movies", root);
        const queue = createJobQueue(db);
        const registry = createJobRegistry();
        registerLibraryJobs(db, registry);
        await queue.enqueue(
          { type: "scan", libraryId: library.id, path: "empty" },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        const claimed = await queue.claim();
        if (!claimed) throw new Error("Scan job was not claimed.");
        await registry.run(claimed);
        expect(await listJobs(db, { state: "queued" })).toHaveLength(0);
        expect(await db.select(itemFixtureFields).from(items)).toHaveLength(0);
        expect(await db.select().from(events)).toMatchObject([
          { kind: "library.changed" },
        ]);
      });
    }));

  test("an empty library scan publishes one library.changed event", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const library = await insertLibrary(db, "Movies", root);
        const queue = createJobQueue(db);
        const registry = createJobRegistry();
        registerLibraryJobs(db, registry);
        await queue.enqueue(
          { type: "scan", libraryId: library.id, path: "." },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        const claimed = await queue.claim();
        if (!claimed) throw new Error("Root job was not claimed.");
        await registry.run(claimed);
        const published = await db
          .select()
          .from(events)
          .where(eq(events.kind, "library.changed"));
        expect(published).toMatchObject([
          {
            kind: "library.changed",
            payload: { kind: "library.changed", libraryId: library.id },
          },
        ]);
        expect(await listJobs(db, { state: "queued" })).toHaveLength(0);
      });
    }));

  test("a missing library rejects", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      const queue = createJobQueue(db);
      const registry = createJobRegistry();
      registerLibraryJobs(db, registry);
      const libraryId = Bun.randomUUIDv7();
      const job = await queue.enqueue(
        { type: "scan", libraryId, path: "." },
        { concurrencyKey: libraryConcurrencyKey(libraryId) },
      );
      const claimed = await queue.claim();
      if (!claimed) throw new Error("Job was not claimed.");
      await expectHandlerError(registry.run(claimed), "NOT_FOUND");
      await queue.complete(claimed);
      expect(job.id).toBe(claimed.id);
    }));

  test("a shows root job fans out once per canonical Show folder", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const tree: Record<string, string[]> = {
          "A Show (2020)/Season 01": [
            "A Show S01E01.mkv",
            "A Show S01E02-E03.mkv",
          ],
          "A Show (2020)/Specials": ["A Show S00E01.mkv"],
          "B Show/Season 02": ["B Show S02E01.mkv"],
          "B Show/Season 02/extras": ["B Show S02E09.mkv"],
        };
        for (const [dir, names] of Object.entries(tree)) {
          await mkdir(join(root, dir), { recursive: true });
          for (const name of names) {
            await writeFile(join(root, dir, name), "dummy");
          }
        }
        const library = await insertLibrary(db, "Shows", root, "shows");
        const queue = createJobQueue(db);
        const registry = createJobRegistry();
        registerLibraryJobs(db, registry);

        const rootJob = await queue.enqueue(
          { type: "scan", libraryId: library.id, path: "." },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        const claimed = await queue.claim();
        expect(claimed?.id).toBe(rootJob.id);
        await registry.run(claimed ?? rootJob);

        const fanned = await listJobs(db, { state: "queued" });
        expect(fanned.map((job) => job.payload)).toEqual([
          {
            type: "scan",
            libraryId: library.id,
            path: "B Show",
            reconcileMissing: true,
            runId: rootJob.id,
          },
          {
            type: "scan",
            libraryId: library.id,
            path: "A Show (2020)",
            reconcileMissing: true,
            runId: rootJob.id,
          },
        ]);
        for (const job of fanned) {
          expect(job.concurrencyKey).toBe(libraryConcurrencyKey(library.id));
        }
      });
    }));

  test("a library scan of a single-show root fans out one root directory scan", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (dir) => {
        const root = join(dir, "Breaking Bad (2008)");
        await mkdir(join(root, "Season 1"), { recursive: true });
        await createVideoFixture(
          join(root, "Season 1", "Breaking Bad - S01E01.mkv"),
        );
        const library = await insertLibrary(db, "Shows", root, "shows");
        const queue = createJobQueue(db);
        const registry = createJobRegistry();
        registerLibraryJobs(db, registry);

        const rootJob = await queue.enqueue(
          { type: "scan", libraryId: library.id, path: "." },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        const claimed = await queue.claim();
        expect(claimed?.id).toBe(rootJob.id);
        await registry.run(claimed ?? rootJob);
        await queue.complete(claimed ?? rootJob);

        const fanned = await listJobs(db, { state: "queued" });
        expect(fanned.map((job) => job.payload)).toEqual([
          {
            type: "scan",
            libraryId: library.id,
            path: ".",
            reconcileMissing: true,
            runId: rootJob.id,
          },
        ]);

        const directory = await queue.claim(["scan"]);
        if (!directory) throw new Error("Root directory scan was not queued.");
        await registry.run(directory);
        await queue.complete(directory);
        const [show] = await db.select(itemFixtureFields).from(items);
        expect(show).toMatchObject({
          kind: "show",
          title: "Breaking Bad",
          canonicalFolder: ".",
          titleKey: "breaking bad (2008)",
        });
        expect(await queue.claim(["scan"])).toBeUndefined();
      });
    }));
});

describe.skipIf(!databaseUrl)("keyframe-index jobs", () => {
  const folder = "Movie (2020)";
  const path = `${folder}/Movie (2020).mp4`;

  async function scannedMovie(db: Database, root: string) {
    await mkdir(join(root, folder), { recursive: true });
    await createKeyframeFixture(join(root, path));
    const library = await insertLibrary(db, "Movies", root);
    await scanDirectory(db, library.id, folder);
    const [version] = await db.select().from(versions);
    if (!version) throw new Error("Fixture scan wrote no Version.");
    expect(version).toMatchObject({
      keyframesSeconds: null,
      lazyIndexPending: true,
    });
    return {
      library,
      version,
      job: {
        type: "keyframe-index" as const,
        libraryId: library.id,
        rootId: library.rootId,
        path,
      },
    };
  }

  test("stores the index on the cache entry and Version and derives the timeline", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const { version, job } = await scannedMovie(db, root);
        await runKeyframeIndexJob(db, job);
        const [entry] = await db.select().from(probeCache);
        expect(entry?.result.keyframesSeconds).toEqual([0, 2, 4, 6, 8, 10]);
        const [after] = await db.select().from(versions);
        expect(after).toMatchObject({
          id: version.id,
          keyframesSeconds: [0, 2, 4, 6, 8, 10],
          lazyIndexPending: false,
          timelineAligned: true,
        });
        const [timeline] = await db.select().from(segmentTimelines);
        expect(timeline?.boundariesSeconds).toEqual([0, 4, 8, 12]);
        expect(after?.segmentTimelineId).toBe(timeline?.id);
      });
    }));

  test("a changed file completes as a no-op", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const { version, job } = await scannedMovie(db, root);
        await appendFile(join(root, path), "mutated");
        await runKeyframeIndexJob(db, job);
        const [after] = await db.select().from(versions);
        expect(after).toMatchObject({
          id: version.id,
          keyframesSeconds: null,
          lazyIndexPending: true,
        });
        const [entry] = await db.select().from(probeCache);
        expect("keyframesSeconds" in (entry?.result ?? {})).toBe(false);
      });
    }));

  test("a file that changes during the read completes as a no-op", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const { version, job } = await scannedMovie(db, root);
        await runKeyframeIndexJob(db, job, async (absolute) => {
          const index = await readKeyframeIndex(absolute);
          await appendFile(absolute, "mutated");
          return index;
        });
        const [after] = await db.select().from(versions);
        expect(after).toMatchObject({
          id: version.id,
          keyframesSeconds: null,
          lazyIndexPending: true,
        });
      });
    }));

  test("a missing file completes as a no-op", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const { version, job } = await scannedMovie(db, root);
        await rm(join(root, path));
        await runKeyframeIndexJob(db, job);
        const [after] = await db.select().from(versions);
        expect(after).toMatchObject({
          id: version.id,
          keyframesSeconds: null,
          lazyIndexPending: true,
        });
      });
    }));

  test("a removed root or library completes as a no-op", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const { library, job } = await scannedMovie(db, root);
        await db.delete(libraries).where(eq(libraries.id, library.id));
        await expect(runKeyframeIndexJob(db, job)).resolves.toBeUndefined();
      });
    }));

  test("a rescan of a replaced file queues a second job while the old one runs", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const { library } = await scannedMovie(db, root);
        const queue = createJobQueue(db);
        const claimed = await queue.claim(["keyframe-index"]);
        if (claimed === undefined) {
          throw new Error("Expected the scan's keyframe-index job.");
        }
        // The running job still reads the old file; the rescan's file is new.
        await appendFile(join(root, path), "mutated");
        await scanDirectory(db, library.id, folder);
        const indexJobs = (await listJobs(db)).filter(
          (row) => row.type === "keyframe-index",
        );
        expect(indexJobs).toHaveLength(2);
        expect(indexJobs.map((row) => row.state).sort()).toEqual([
          "queued",
          "running",
        ]);
      });
    }));

  test("a rescan keeps an index that landed after its probe", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const { library, version, job } = await scannedMovie(db, root);
        // A rescan whose cache read predates the index job's commit: the
        // write must take the index state from the cache row, not the stale
        // probe snapshot.
        const base = await libraryScanSource(db, library);
        await scanDirectory(db, library.id, folder, {
          source: {
            ...base,
            probe: async (file: RootedPath) => {
              const member = await base.probe(file);
              await runKeyframeIndexJob(db, job);
              return member;
            },
          },
        });
        const [after] = await db.select().from(versions);
        expect(after).toMatchObject({
          id: version.id,
          keyframesSeconds: [0, 2, 4, 6, 8, 10],
          lazyIndexPending: false,
        });
      });
    }));

  test("a rescan keeps an unsupported index that landed after its probe", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const { library, version, job } = await scannedMovie(db, root);
        const base = await libraryScanSource(db, library);
        await scanDirectory(db, library.id, folder, {
          source: {
            ...base,
            probe: async (file: RootedPath) => {
              const member = await base.probe(file);
              await runKeyframeIndexJob(db, job, async () => ({
                keyframesSeconds: null,
                bytesRead: 0,
              }));
              return member;
            },
          },
        });
        const [after] = await db.select().from(versions);
        expect(after).toMatchObject({
          id: version.id,
          keyframesSeconds: null,
          lazyIndexPending: false,
        });
      });
    }));

  test("a retry after the index committed still queues the stored outputs", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        await mkdir(join(root, folder), { recursive: true });
        await createKeyframeFixture(join(root, path));
        const library = await insertLibrary(db, "Movies", root);
        await db
          .update(libraries)
          .set({ configuration: { storedVersions: twoRungPolicy } })
          .where(eq(libraries.id, library.id));
        await scanDirectory(db, library.id, folder);
        const job = {
          type: "keyframe-index" as const,
          libraryId: library.id,
          rootId: library.rootId,
          path,
        };
        await runKeyframeIndexJob(db, job);
        // The first run's handoff is lost, as if it failed after the commit.
        await db.delete(jobs).where(eq(jobs.type, "store"));
        await runKeyframeIndexJob(db, job);
        expect(
          (await listJobs(db)).some(
            (row) =>
              row.type === "store" &&
              (row.payload as { sourceFileId?: string }).sourceFileId !==
                undefined,
          ),
        ).toBe(true);
      });
    }));

  test("an index that lands after the scan queues the stored outputs it made eligible", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        await mkdir(join(root, folder), { recursive: true });
        await createKeyframeFixture(join(root, path));
        const library = await insertLibrary(db, "Movies", root);
        await db
          .update(libraries)
          .set({ configuration: { storedVersions: twoRungPolicy } })
          .where(eq(libraries.id, library.id));
        await scanDirectory(db, library.id, folder);
        // bestSources needs an aligned timeline, so no store job exists yet.
        expect(
          (await listJobs(db)).some(
            (row) =>
              row.type === "store" &&
              (row.payload as { sourceFileId?: string }).sourceFileId !==
                undefined,
          ),
        ).toBe(false);
        await runKeyframeIndexJob(db, {
          type: "keyframe-index",
          libraryId: library.id,
          rootId: library.rootId,
          path,
        });
        const [file] = await db.select().from(files);
        expect(
          (await listJobs(db)).filter(
            (row) =>
              row.type === "store" &&
              (row.payload as { sourceFileId?: string }).sourceFileId ===
                file?.id,
          ),
        ).not.toHaveLength(0);
      });
    }));

  test("an already-indexed file completes without reading again", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const { job } = await scannedMovie(db, root);
        let reads = 0;
        const readIndex = async (absolute: string) => {
          reads++;
          return readKeyframeIndex(absolute);
        };
        await runKeyframeIndexJob(db, job, readIndex);
        await runKeyframeIndexJob(db, job, readIndex);
        expect(reads).toBe(1);
      });
    }));

  test("a blocked index read renews its lease through the worker", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        await scannedMovie(db, root);
        const [queued] = await listJobs(db, { type: "keyframe-index" });
        if (queued === undefined) throw new Error("Expected an index job.");
        const reading = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const errors: unknown[] = [];
        const registry = createJobRegistry();
        registry.register("keyframe-index", (payload) =>
          runKeyframeIndexJob(db, payload, async (absolute) => {
            reading.resolve();
            await release.promise;
            return readKeyframeIndex(absolute);
          }),
        );
        const worker = await startJobWorker(db, registry, {
          pollIntervalMs: 50,
          queueOptions: { renewMs: 20 },
          onError: (error) => errors.push(error),
        });
        try {
          await reading.promise;
          const running = await waitForJobState(db, queued.id, "running");
          // Observe a renewal while the real read is blocked. A 300 ms lease
          // and a one-second sleep tested CI scheduling as much as renewal.
          const deadline = Date.now() + 5_000;
          let renewed = running;
          while (
            renewed.leaseExpiresAt.getTime() <=
              running.leaseExpiresAt.getTime() &&
            Date.now() < deadline
          ) {
            await Bun.sleep(10);
            renewed =
              (await listJobs(db, { type: "keyframe-index" })).find(
                (job) => job.id === queued.id,
              ) ?? renewed;
          }
          expect(renewed.leaseExpiresAt.getTime()).toBeGreaterThan(
            running.leaseExpiresAt.getTime(),
          );
          release.resolve();
          const done = await waitForJobState(db, queued.id, "completed");
          expect(done.attempts).toBe(1);
          expect(done.error).toBeNull();
          const [after] = await db.select().from(versions);
          expect(after?.lazyIndexPending).toBe(false);
          expect(errors).toEqual([]);
        } finally {
          release.resolve();
          await worker.stop();
        }
      });
    }));

  test("a library scan claims while that library's index job runs", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const { library, job } = await scannedMovie(db, root);
        const queue = createJobQueue(db);
        await queue.enqueue(job, {
          concurrencyKey: keyframesConcurrencyKey(library.id),
        });
        const running = await queue.claim(["keyframe-index"]);
        expect(running?.payload).toEqual(job);
        const scan = await queue.enqueue(
          { type: "scan", libraryId: library.id, path: folder },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        const claimed = await queue.claim(["scan"]);
        expect(claimed?.id).toBe(scan.id);
      });
    }));
});

describe.skipIf(!databaseUrl)("scan-queued keyframe-index jobs", () => {
  const folder = "Movie (2020)";

  test("a directory scan queues one job per unindexed single-File Version", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        await mkdir(join(root, folder), { recursive: true });
        await createKeyframeFixture(join(root, folder, "Movie (2020).mp4"));
        await createKeyframeFixture(
          join(root, folder, "Movie (2020) 1080p.mp4"),
          { gop: 75 },
        );
        const library = await insertLibrary(db, "Movies", root);
        await scanDirectory(db, library.id, folder);
        const queued = await listJobs(db, { state: "queued" });
        expect(
          queued
            .map((job) => job.payload)
            .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        ).toEqual(
          [
            {
              type: "keyframe-index" as const,
              libraryId: library.id,
              rootId: library.rootId,
              path: `${folder}/Movie (2020) 1080p.mp4`,
            },
            {
              type: "keyframe-index" as const,
              libraryId: library.id,
              rootId: library.rootId,
              path: `${folder}/Movie (2020).mp4`,
            },
          ].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        );
        for (const job of queued) {
          expect(job.type).toBe("keyframe-index");
          expect(job.priority).toBe(-5);
          expect(job.concurrencyKey).toBe(keyframesConcurrencyKey(library.id));
        }
      });
    }));

  test("a rescan queues no duplicate and the stored index survives it", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        await mkdir(join(root, folder), { recursive: true });
        const file = join(root, folder, "Movie (2020).mp4");
        await createKeyframeFixture(file);
        const library = await insertLibrary(db, "Movies", root);
        await scanDirectory(db, library.id, folder);
        expect(
          (await listJobs(db)).filter((job) => job.type === "keyframe-index"),
        ).toHaveLength(1);
        // The index landing makes a later rescan leave no pending work.
        await runKeyframeIndexJob(db, {
          type: "keyframe-index",
          libraryId: library.id,
          rootId: library.rootId,
          path: `${folder}/Movie (2020).mp4`,
        });
        await createJobQueue(db).enqueue(
          { type: "scan", libraryId: library.id, path: "." },
          { concurrencyKey: libraryConcurrencyKey(library.id) },
        );
        await scanDirectory(db, library.id, folder);
        expect(
          (await listJobs(db)).filter((job) => job.type === "keyframe-index"),
        ).toHaveLength(1);
        const [version] = await db.select().from(versions);
        expect(version?.keyframesSeconds).toEqual([0, 2, 4, 6, 8, 10]);
        expect(version?.lazyIndexPending).toBe(false);
      });
    }));

  test("an index-carrying probe queues no job", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        await mkdir(join(root, folder), { recursive: true });
        await createKeyframeFixture(join(root, folder, "Movie (2020).mp4"));
        const library = await insertLibrary(db, "Movies", root);
        await scanDirectory(db, library.id, folder, {
          probe: probeWithIndex,
        });
        expect(
          (await listJobs(db)).filter((job) => job.type === "keyframe-index"),
        ).toHaveLength(0);
        const [version] = await db.select().from(versions);
        expect(version?.keyframesSeconds).toEqual([0, 2, 4, 6, 8, 10]);
      });
    }));

  test("a split Episode Version queues no job", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const showDir = join(root, "Show", "Season 01");
        await mkdir(showDir, { recursive: true });
        await createVideoFixture(join(showDir, "Show S01E01 - part1.mkv"));
        await createVideoFixture(join(showDir, "Show S01E01 - part2.mkv"));
        const library = await insertLibrary(db, "Shows", root, "shows");
        await scanShowDirectory(db, library.id, "Show");
        expect(
          (await listJobs(db)).filter((job) => job.type === "keyframe-index"),
        ).toHaveLength(0);
        const [version] = await db.select().from(versions);
        expect(version).toMatchObject({
          keyframesSeconds: null,
          lazyIndexPending: false,
        });
      });
    }));

  test("an existing split Version rescanned through one File queues no job", () =>
    withDatabase(async (db) => {
      await migrateDatabase(db);
      await withTempRoot(async (root) => {
        const showDir = join(root, "Show", "Season 01");
        await mkdir(showDir, { recursive: true });
        await createVideoFixture(join(showDir, "Show S01E01 - part1.mkv"));
        await createVideoFixture(join(showDir, "Show S01E01 - part2.mkv"));
        const library = await insertLibrary(db, "Shows", root, "shows");
        await scanShowDirectory(db, library.id, "Show");
        const renamed = "Show/Season 01/Show S01E01 1080p.mkv";
        await rename(
          join(showDir, "Show S01E01 - part2.mkv"),
          join(root, renamed),
        );
        await scanShowDirectory(db, library.id, "Show", {
          reconcileMissing: true,
          changes: [
            {
              kind: "move",
              rootId: library.rootId,
              path: renamed,
              previousPath: "Show/Season 01/Show S01E01 - part2.mkv",
              providerIds: {},
            },
          ],
        });
        expect(
          (await listJobs(db)).filter((job) => job.type === "keyframe-index"),
        ).toHaveLength(0);
      });
    }));
});
