import { reachServer, ServerUnreachable } from "./api.ts";
import { webBase } from "./paths.js";

/** The icon key a section row renders; AdminNav maps each key to a Lucide component. */
export type AdminIcon =
  | "gauge"
  | "activity"
  | "library"
  | "users"
  | "shield-check"
  | "puzzle"
  | "settings"
  | "user-round"
  | "circle-play"
  | "history";

/** One admin section: sidebar row, phone list row and search target. */
export type AdminSection = {
  id: string;
  href: string;
  label: string;
  icon: AdminIcon;
  keywords: readonly string[];
};

/** The admin sections grouped as the sidebar and phone list show them. */
export const adminSectionGroups: readonly (readonly AdminSection[])[] = [
  [
    {
      id: "overview",
      href: `${webBase}/admin/overview`,
      label: "Overview",
      icon: "gauge",
      keywords: ["health", "status", "server", "database", "scan", "playing"],
    },
    {
      id: "activity",
      href: `${webBase}/admin/activity`,
      label: "Activity",
      icon: "activity",
      keywords: [
        "sessions",
        "playing",
        "streams",
        "store",
        "jobs",
        "transcode",
      ],
    },
  ],
  [
    {
      id: "libraries",
      href: `${webBase}/admin/libraries`,
      label: "Libraries",
      icon: "library",
      keywords: ["media", "folders", "roots", "scan", "policies", "versions"],
    },
    {
      id: "users",
      href: `${webBase}/admin/users`,
      label: "Users",
      icon: "users",
      keywords: [
        "accounts",
        "invite",
        "sessions",
        "password",
        "access",
        "bitrate",
      ],
    },
    {
      id: "groups",
      href: `${webBase}/admin/groups`,
      label: "Groups",
      icon: "shield-check",
      keywords: ["permissions", "roles"],
    },
  ],
  [
    {
      id: "plugins",
      href: `${webBase}/admin/plugins`,
      label: "Plugins",
      icon: "puzzle",
      keywords: ["extensions", "registry", "install"],
    },
    {
      id: "general",
      href: `${webBase}/admin/settings`,
      label: "General",
      icon: "settings",
      keywords: [
        "proxies",
        "bitrate",
        "watch history",
        "threshold",
        "store window",
        "artwork",
        "provider keys",
        "tmdb",
        "oidc",
        "sign-in",
        "secret",
      ],
    },
  ],
];

/** The personal settings every user gets, ahead of the admin groups. */
export const personalSections: readonly AdminSection[] = [
  {
    id: "account",
    href: `${webBase}/settings/account`,
    label: "Account",
    icon: "user-round",
    keywords: ["name", "display name", "password", "profile"],
  },
  {
    id: "playback",
    href: `${webBase}/settings/playback`,
    label: "Playback",
    icon: "circle-play",
    keywords: ["direct stream", "quality", "autoplay", "next episode"],
  },
  {
    id: "history",
    href: `${webBase}/settings/history`,
    label: "History",
    icon: "history",
    keywords: ["watch history", "watched", "plays", "recently watched"],
  },
];

/** Every admin section, flat, in display order. */
export const adminSections: readonly AdminSection[] = adminSectionGroups.flat();

/** Sections whose label or keywords contain the query; admin sections only appear for admins. */
export function matchSections(
  query: string,
  admin: boolean,
): readonly AdminSection[] {
  const all = admin
    ? [...personalSections, ...adminSections]
    : personalSections;
  const needle = query.trim().toLowerCase();
  if (needle === "") return all;
  return all.filter(
    (section) =>
      section.label.toLowerCase().includes(needle) ||
      section.keywords.some((word) => word.toLowerCase().includes(needle)),
  );
}

/** The section a URL belongs to; `/admin` is overview, prefixes count. */
export function currentSection(url: URL): string | undefined {
  const path = url.pathname;
  if (path === `${webBase}/admin` || path === `${webBase}/admin/`)
    return "overview";
  for (const section of [...personalSections, ...adminSections]) {
    if (path === section.href || path.startsWith(`${section.href}/`))
      return section.id;
  }
  return undefined;
}

/** Depth of a settings pathname: `/web/admin` or `/web/settings` is 0, a section is 1, a detail page is 2. */
function adminDepth(pathname: string): number | undefined {
  if (!pathname.startsWith(`${webBase}/`)) return undefined;
  const path = pathname.slice(webBase.length);
  if (
    path === "/admin" ||
    path === "/admin/" ||
    path === "/settings" ||
    path === "/settings/"
  )
    return 0;
  if (!path.startsWith("/admin/") && !path.startsWith("/settings/"))
    return undefined;
  return path.replace(/\/+$/, "").split("/").length - 2;
}

/** "push" when the admin path grows deeper, "pop" when it shrinks, else null. */
export function navDirection(from: string, to: string): "push" | "pop" | null {
  const before = adminDepth(new URL(from, "http://x").pathname);
  const after = adminDepth(new URL(to, "http://x").pathname);
  if (before === undefined || after === undefined) return null;
  if (after > before) return "push";
  if (after < before) return "pop";
  return null;
}

/** Reads /readyz: Thalia answers 200 when ready and a JSON 503 when its database is down; anything else means Thalia did not answer. */
export async function checkHealth(
  transport?: typeof fetch,
): Promise<"ready" | "no-database" | "unreachable"> {
  try {
    const response = await reachServer("/readyz", undefined, transport);
    if (response.ok) return "ready";
    if (response.status === 503) return "no-database";
    return "unreachable";
  } catch (error) {
    if (error instanceof ServerUnreachable) return "unreachable";
    throw error;
  }
}
