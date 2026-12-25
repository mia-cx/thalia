<script lang="ts">
import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
import DownloadIcon from "@lucide/svelte/icons/download";
import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
import HeartIcon from "@lucide/svelte/icons/heart";
import PlayIcon from "@lucide/svelte/icons/play";
import RotateCcwIcon from "@lucide/svelte/icons/rotate-ccw";
import StarIcon from "@lucide/svelte/icons/star";
import { onDestroy, onMount } from "svelte";
import { toast } from "svelte-sonner";
import { page } from "$app/state";
import { client } from "$lib/api.ts";
import {
  cardLabel,
  type DetailChild,
  episodeCode,
  type ItemDetail,
  upNextEpisode,
} from "$lib/browse.ts";
import { Button } from "$lib/components/ui/button/index.ts";
import * as DropdownMenu from "$lib/components/ui/dropdown-menu/index.ts";
import * as Popover from "$lib/components/ui/popover/index.ts";
import * as Tooltip from "$lib/components/ui/tooltip/index.ts";
import {
  type DownloadRecord,
  downloads,
  downloadsSupported,
} from "$lib/downloads/index.ts";
import { readFailure } from "$lib/errors.ts";
import { followLibrary } from "$lib/events.ts";
import { offlineProgress, refreshPositions } from "$lib/offline-progress.ts";
import { webBase } from "$lib/paths.js";
import { pickVersion } from "$lib/playback.ts";
import { createRatingWrites } from "$lib/rating.ts";
import { resource } from "$lib/resource.svelte.ts";

const {
  detail,
  reload,
  episodes = detail.children,
  offline = false,
}: {
  detail: ItemDetail;
  /** Reloads the page's detail resource, after a refresh job ends. */
  reload: () => void;
  /** The Episodes the up next pill chooses from; defaults to the Item's children. */
  episodes?: readonly DetailChild[];
  /** The detail came from a download without the server: only Play and the download's state remain. */
  offline?: boolean;
} = $props();

const admin = $derived(page.data.me?.admin === true);
const userId = $derived(page.data.me?.user.id);

// Resume on the Version the viewer was watching, from where the server says
// that Version picks up.
const start = resource(async () => {
  if (offline) {
    const [version] = detail.versions;
    if (version === undefined) return null;
    const positionSeconds =
      userId === undefined ? null : offlineProgress.resumeAt(userId, detail.id);
    return { versionId: version.id, positionSeconds: positionSeconds ?? 0 };
  }
  const progress = await client.playback.getProgress({ itemId: detail.id });
  const version = pickVersion(detail.versions, null, progress?.versionId);
  if (version === undefined) return null;
  if (progress === null || progress.completed)
    return { versionId: version.id, positionSeconds: 0 };
  const { positionSeconds } = await client.playback.resume({
    itemId: detail.id,
    versionId: version.id,
  });
  return { versionId: version.id, positionSeconds };
});

// Offline, Play opens the download rather than a server session.
const href = (versionId: string, from?: number) =>
  `${webBase}/play/${detail.id}?version=${versionId}${from === undefined ? "" : `&t=${from}`}${offline ? "&offline" : ""}`;

// A failed read still offers Play; the player reports what went wrong.
const fallback = $derived(
  start.failure && detail.versions[0]
    ? { versionId: detail.versions[0].id, positionSeconds: 0 }
    : undefined,
);
const choice = $derived(start.data ?? fallback);

// On Show and Season pages the pill plays the Episode that is up next.
const upNext = $derived.by<DetailChild | undefined>(() => {
  if (detail.kind !== "show" && detail.kind !== "season") return undefined;
  return upNextEpisode(episodes);
});

const marks = resource(() => client.marks.get({ itemId: detail.id }));
let favourite = $state<boolean | undefined>(undefined);
const ratingWrites = createRatingWrites((next) =>
  client.marks.setRating({ itemId: detail.id, rating: next }),
);
const favoured = $derived(favourite ?? marks.data?.favourite ?? false);
const played = $derived(marks.data?.played ?? false);
const current = $derived(
  ($ratingWrites === undefined ? marks.data?.rating : $ratingWrites) ?? 0,
);
const stars = $derived(Math.round(current / 2));
const rated = $derived(stars > 0);

async function togglePlayed() {
  try {
    await client.marks.setPlayed({ itemId: detail.id, played: !played });
    await Promise.all([marks.reload(), start.reload()]);
    reload();
  } catch (error) {
    toast.error(readFailure(error).message);
  }
}

async function toggleFavourite() {
  const next = !favoured;
  favourite = next;
  try {
    await client.marks.setFavourite({ itemId: detail.id, favourite: next });
  } catch {
    favourite = !next;
    toast.error("Couldn't update favourites");
  }
}

let hovered = $state(0);
let focusStar = $state(0);
let ratingOpen = $state(false);
const preview = $derived(hovered > 0 ? hovered : stars);
const tabStop = $derived(focusStar > 0 ? focusStar : Math.max(1, stars));

async function pick(n: number) {
  ratingOpen = false;
  if (!(await ratingWrites.write(n * 2)))
    toast.error("Couldn't save the rating");
}

async function clearRating() {
  ratingOpen = false;
  if (!(await ratingWrites.write(null)))
    toast.error("Couldn't clear the rating");
}

function moveStars(event: KeyboardEvent) {
  const step =
    event.key === "ArrowRight" || event.key === "ArrowUp"
      ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowDown"
        ? -1
        : 0;
  if (step === 0) return;
  event.preventDefault();
  const next = Math.min(5, Math.max(1, tabStop + step));
  hovered = next;
  focusStar = next;
  const star = document.querySelector<HTMLElement>(`[data-star="${next}"]`);
  star?.focus();
}

const downloadVersion = $derived(detail.versions[0]);
const downloadable = $derived(
  (detail.kind === "movie" || detail.kind === "episode") &&
    detail.canDownload &&
    downloadsSupported() &&
    !$downloads.unavailable &&
    downloadVersion !== undefined,
);
const downloadRecord = $derived(
  $downloads.records.find((record) => record.itemId === detail.id),
);

// A download keeps where the viewer left off, to resume without the server.
const downloaded = $derived(downloadRecord !== undefined);
$effect(() => {
  if (downloaded && !offline && userId !== undefined)
    void refreshPositions(userId, [detail.id]);
});

function downloadLabel(record: DownloadRecord | undefined): string {
  if (record === undefined) return "Download";
  switch (record.state) {
    case "queued":
    case "downloading":
      return record.bytes > 0
        ? `Downloading, ${Math.round((record.written / record.bytes) * 100)}%`
        : "Downloading";
    case "paused":
      return "Download paused";
    case "failed":
      return "Download failed";
    case "complete":
      return "Downloaded";
  }
}

async function downloadItem() {
  if (downloadVersion === undefined) return;
  try {
    await downloads.start({
      itemId: detail.id,
      versionId: downloadVersion.id,
      title: cardLabel(detail),
      bytes: downloadVersion.bytes,
      container: downloadVersion.container,
      streams: [...downloadVersion.streams],
      subtitles: detail.subtitles,
      detail: $state.snapshot(detail),
    });
  } catch {
    toast.error("Couldn't start the download");
  }
}

let refreshAbort: AbortController | undefined;

async function refreshMetadata() {
  try {
    await client.items.refresh({ id: detail.id });
    toast.success("Refreshing metadata");
    refreshAbort?.abort();
    refreshAbort = new AbortController();
    // The job publishes a change per step: metadata, artwork and, for a
    // Show, its children. Keep reloading on each until the next refresh.
    void followLibrary(
      (signal) => client.events.stream(undefined, { signal }),
      null,
      reload,
      refreshAbort.signal,
    );
  } catch {
    toast.error("Couldn't refresh metadata");
  }
}

onMount(() => {
  if (downloadsSupported()) void downloads.restore();
});
onDestroy(() => refreshAbort?.abort());
</script>

<div class="flex min-h-11 items-center gap-2 sm:gap-3">
  {#if detail.kind === "movie" || detail.kind === "episode"}
    {#if choice}
      {#if choice.positionSeconds > 0}
        <Button size="pill" class="max-sm:flex-1 max-sm:min-w-0" href={href(choice.versionId)}>
          <PlayIcon fill="currentColor" />
          Resume
        </Button>
        <Tooltip.Root>
          <Tooltip.Trigger>
            {#snippet child({ props })}
              <Button
                {...props}
                variant="glass"
                size="icon-lg"
                class="size-11"
                href={href(choice.versionId, 0)}
                aria-label="Play from start"
              >
                <RotateCcwIcon />
              </Button>
            {/snippet}
          </Tooltip.Trigger>
          <Tooltip.Content>Play from start</Tooltip.Content>
        </Tooltip.Root>
      {:else}
        <Button size="pill" class="max-sm:flex-1 max-sm:min-w-0" href={href(choice.versionId)}>
          <PlayIcon fill="currentColor" />
          Play
        </Button>
      {/if}
    {/if}
  {:else if upNext !== undefined}
    <Button size="pill" class="max-sm:flex-1 max-sm:min-w-0" href="{webBase}/play/{upNext.id}">
      <PlayIcon fill="currentColor" />
      {upNext.progress !== null &&
      !upNext.progress.completed &&
      upNext.progress.positionSeconds > 0
        ? `Resume ${episodeCode(upNext) ?? ""}`
        : `Play ${episodeCode(upNext) ?? ""}`}
    </Button>
  {/if}

  {#if !offline}
    <Tooltip.Root>
      <Tooltip.Trigger>
        {#snippet child({ props })}
          <Button
            {...props}
            variant="glass"
            size="icon-lg"
            class="size-11"
            onclick={toggleFavourite}
            aria-label="Favourite"
            aria-pressed={favoured}
          >
            <HeartIcon fill={favoured ? "currentColor" : "none"} />
          </Button>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content
        >{favoured ? "Remove from favourites" : "Add to favourites"}</Tooltip.Content
      >
    </Tooltip.Root>

    <Popover.Root bind:open={ratingOpen}>
      <Popover.Trigger>
        {#snippet child({ props })}
          <Button
            {...props}
            variant="glass"
            size="icon-lg"
            class="size-11 {rated ? 'text-tint' : ''}"
            aria-label={rated ? `Rated ${stars} of 5` : "Rate"}
          >
            <StarIcon fill={rated ? "currentColor" : "none"} />
          </Button>
        {/snippet}
      </Popover.Trigger>
      <Popover.Content class="w-auto p-3">
        <div
          role="radiogroup"
          aria-label="Rating"
          tabindex="-1"
          class="flex items-center gap-1"
          onkeydown={moveStars}
        >
          {#each [1, 2, 3, 4, 5] as n (n)}
            <button
              type="button"
              role="radio"
              aria-checked={stars === n}
              aria-label="{n} {n === 1 ? 'star' : 'stars'}"
              data-star={n}
              tabindex={n === tabStop ? 0 : -1}
              onfocus={() => (focusStar = n)}
              class="rounded-xs p-0.5 text-label-secondary outline-none hover:text-label focus-visible:text-label"
              onmouseenter={() => (hovered = n)}
              onmouseleave={() => (hovered = 0)}
              onclick={() => pick(n)}
            >
              <StarIcon
                class="size-6"
                fill={n <= preview ? "currentColor" : "none"}
              />
            </button>
          {/each}
          {#if rated}
            <Button
              variant="ghost"
              size="sm"
              class="ms-2"
              onclick={clearRating}
            >
              Clear rating
            </Button>
          {/if}
        </div>
      </Popover.Content>
    </Popover.Root>
  {/if}

  {#if downloadable}
    {@const dl = downloadLabel(downloadRecord)}
    <Tooltip.Root>
      <Tooltip.Trigger>
        {#snippet child({ props })}
          {#if downloadRecord === undefined}
            <Button
              {...props}
              variant="glass"
              size="icon-lg"
              class="size-11"
              onclick={downloadItem}
              aria-label="Download"
            >
              <DownloadIcon />
            </Button>
          {:else}
            <Button
              {...props}
              variant="glass"
              size="icon-lg"
              class="size-11 text-tint"
              href="{webBase}/downloads"
              aria-label={dl}
            >
              {#if downloadRecord.state === "complete"}
                <CircleCheckIcon />
              {:else}
                <DownloadIcon />
              {/if}
            </Button>
          {/if}
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content>{dl}</Tooltip.Content>
    </Tooltip.Root>
  {/if}

  {#if !offline}
    <DropdownMenu.Root>
      <DropdownMenu.Trigger>
        {#snippet child({ props })}
          <Button
            {...props}
            variant="glass"
            size="icon-lg"
            class="size-11"
            aria-label="More actions"
          >
            <EllipsisIcon />
          </Button>
        {/snippet}
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end">
        <DropdownMenu.Item onSelect={() => void togglePlayed()}>
          {played ? "Mark as unwatched" : "Mark as watched"}
        </DropdownMenu.Item>
        {#if admin}
          <DropdownMenu.Separator />
          <DropdownMenu.Item onSelect={() => void refreshMetadata()}>
            Refresh metadata
          </DropdownMenu.Item>
        {/if}
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  {/if}
</div>
