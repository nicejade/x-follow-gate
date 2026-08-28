/**
 * Routing for the one visible X tab the unfollow queue writes through.
 *
 * Every write happens in a tab the user can see, in their own session, one at a
 * time. Three rules make that true and are the reason this module exists:
 *
 * 1. **Reuse, never multiply.** An existing X tab is navigated to the target
 *    profile. A second tab would let two pages act at once, which is exactly the
 *    pattern automated-abuse detection looks for.
 * 2. **Open only when necessary.** A write needs an X context. When the user has
 *    none open, one tab is created and brought to the front — the same pattern
 *    the sync path already uses — instead of pausing with no explanation.
 * 3. **Readiness is proven, not assumed.** The tab must actually be on the
 *    target profile and finished loading before a command is issued, and the
 *    command counts as delivered only when the content script acknowledges it.
 */

import type { ExtensionMessage } from "@/shared/messages";
import { normalizeHandle } from "@/shared/rules";
import type { AccountIdentity, FollowingUser } from "@/shared/types";

const X_HOSTS = ["x.com", "twitter.com"] as const;

/**
 * Growing delays that wait for a profile navigation to settle.
 *
 * A fixed 5 s poll is shorter than a jittery TLS/HTML fetch, and X is an SPA:
 * `tabs.status === "complete"` can land well before the URL and isolated world
 * catch up. The ladder starts tight so a warm tab is not delayed, then stretches
 * so a slow connection still settles before the tick gives up.
 *
 * Sum of waits: 26.75 s. Tests may override with `attempts` / `intervalMs`.
 */
export const PROFILE_READY_DELAYS_MS: readonly number[] = Object.freeze([
  250, 500, 750, 1_250, 2_000, 3_000, 4_500, 6_500, 8_000,
]);

/**
 * Growing delays between content-script delivery attempts. After a navigation the
 * isolated world can be gone for a beat even once the tab reports `complete`.
 * Sum of waits: 7.75 s.
 */
export const CONTENT_READY_DELAYS_MS: readonly number[] = Object.freeze([
  250, 500, 1_000, 2_000, 4_000,
]);

/** Kept for tests that drive a fixed poll via `attempts` / `intervalMs`. */
export const READINESS_ATTEMPTS = PROFILE_READY_DELAYS_MS.length;
export const READINESS_INTERVAL_MS = 250;

export type TabRouteReason = "missing-tab" | "not-ready";
export type TabRoute = { ok: true; tabId: number } | { ok: false; reason: TabRouteReason };

export interface RouteOptions {
  /** Injected so the readiness poll is deterministic under test. */
  wait?: (delayMs: number) => Promise<void>;
  attempts?: number;
  intervalMs?: number;
  delaysMs?: readonly number[];
}

export interface SendUnfollowOptions {
  attempts?: number;
  retryDelayMs?: number;
  delaysMs?: readonly number[];
  wait?: (delayMs: number) => Promise<void>;
}

interface TabLike {
  id?: number;
  url?: string;
  active?: boolean;
  status?: string;
}

export function profileUrl(handle: string): string {
  return `https://x.com/${normalizeHandle(handle)}`;
}

function parseXUrl(url: string | undefined): URL | null {
  if (typeof url !== "string" || url === "") {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") {
    return null;
  }

  const isXHost = X_HOSTS.some(
    (host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`),
  );

  return isXHost ? parsed : null;
}

export function isXTabUrl(url: string | undefined): boolean {
  return parseXUrl(url) !== null;
}

/** True only for the profile root; a status or `/following` page is not it. */
export function isProfileUrl(url: string | undefined, handle: string): boolean {
  const parsed = parseXUrl(url);
  if (parsed === null) {
    return false;
  }

  const path = parsed.pathname.replace(/\/+$/, "").toLowerCase();

  return path === `/${normalizeHandle(handle)}`;
}

/**
 * Picks the tab to write through: one already showing the profile, else the
 * active X tab, else the first X tab. Returns `null` when the user has no X
 * context open.
 */
function pickTab(tabs: TabLike[], handle: string): TabLike | null {
  const candidates = tabs.filter((tab) => typeof tab.id === "number" && isXTabUrl(tab.url));

  return (
    candidates.find((tab) => isProfileUrl(tab.url, handle)) ??
    candidates.find((tab) => tab.active === true) ??
    candidates[0] ??
    null
  );
}

async function queryXTabs(): Promise<TabLike[]> {
  return await chrome.tabs.query({ url: ["https://x.com/*", "https://twitter.com/*"] });
}

/**
 * Ensures there is exactly one X tab to write through, creating one when the
 * user has none open. Mirrors the sync coordinator's `ensureFollowingTab`.
 */
async function ensureWriteTab(handle: string): Promise<number | null> {
  const url = profileUrl(handle);

  try {
    const existing = pickTab(await queryXTabs(), handle);
    if (existing !== null && typeof existing.id === "number") {
      await chrome.tabs.update(
        existing.id,
        isProfileUrl(existing.url, handle) ? { active: true } : { url, active: true },
      );

      return existing.id;
    }

    const created = await chrome.tabs.create({ url, active: true });

    return typeof created.id === "number" ? created.id : null;
  } catch {
    return null;
  }
}

/**
 * Builds the wait ladder. An explicit `attempts` / interval keeps tests on a
 * fixed poll; production uses the growing fallback so jitter is absorbed.
 */
export function resolveDelayLadder(
  options: { delaysMs?: readonly number[]; attempts?: number; intervalMs?: number },
  fallback: readonly number[],
  defaultIntervalMs: number,
): number[] {
  if (options.delaysMs !== undefined) {
    return [...options.delaysMs];
  }

  if (options.attempts !== undefined || options.intervalMs !== undefined) {
    const count = Math.max(1, options.attempts ?? fallback.length);
    const interval = Math.max(0, options.intervalMs ?? defaultIntervalMs);

    return Array.from({ length: count }, () => interval);
  }

  return [...fallback];
}

/** Login / challenge walls that will never become the target profile. */
export function isBlockingXUrl(url: string | undefined): boolean {
  const parsed = parseXUrl(url);
  if (parsed === null) {
    return false;
  }

  return /\/(login|i\/flow)\b/i.test(parsed.pathname);
}

/**
 * Waits until the tab is on the target profile and has finished loading.
 *
 * A tab that disappears is `missing-tab`. A tab that is still loading — or is
 * on the wrong page because the SPA has not caught up — is `not-ready`, so the
 * caller can retry instead of pausing the queue. A finished login wall is
 * treated as missing context: waiting longer will not produce the profile.
 */
async function waitForProfile(
  tabId: number,
  handle: string,
  options: { wait: (delayMs: number) => Promise<void>; delaysMs: readonly number[] },
): Promise<TabRoute> {
  for (let attempt = 0; attempt < options.delaysMs.length; attempt += 1) {
    let tab: TabLike;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      // The user closed the tab mid-navigation.
      return { ok: false, reason: "missing-tab" };
    }

    if (isProfileUrl(tab.url, handle) && tab.status === "complete") {
      return { ok: true, tabId };
    }

    // Skip the first reading: `tabs.update` has just been issued, so a leftover
    // login URL can still be the complete document for one tick.
    if (attempt > 0 && tab.status === "complete" && isBlockingXUrl(tab.url)) {
      return { ok: false, reason: "missing-tab" };
    }

    await options.wait(options.delaysMs[attempt] ?? 0);
  }

  return { ok: false, reason: "not-ready" };
}

/**
 * Brings the single write tab to the target profile.
 *
 * A tab that is already on the profile is only activated, so a queue that walks
 * back to the same account does not reload the page unnecessarily.
 */
export async function routeToProfile(
  handle: string,
  options: RouteOptions = {},
): Promise<TabRoute> {
  const delaysMs = resolveDelayLadder(options, PROFILE_READY_DELAYS_MS, READINESS_INTERVAL_MS);
  const poll = {
    wait: options.wait ?? defaultWait,
    delaysMs,
  };

  const tabId = await ensureWriteTab(handle);
  if (tabId === null) {
    return { ok: false, reason: "missing-tab" };
  }

  return await waitForProfile(tabId, handle, poll);
}

function defaultWait(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

/**
 * Issues the one command that may unfollow the target.
 *
 * A rejected send means the content script is not listening in that tab yet.
 * The caller retries the tick rather than treating it as a missing tab.
 */
export async function sendUnfollowOne(
  tabId: number,
  target: FollowingUser,
  account: AccountIdentity,
  interval: { intervalMinSec: number; intervalMaxSec: number },
  options: SendUnfollowOptions = {},
): Promise<boolean> {
  const message: ExtensionMessage = {
    type: "UNFOLLOW_ONE",
    target,
    account,
    intervalMinSec: interval.intervalMinSec,
    intervalMaxSec: interval.intervalMaxSec,
  };
  const wait = options.wait ?? defaultWait;
  const delaysMs =
    options.delaysMs ??
    (options.attempts !== undefined || options.retryDelayMs !== undefined
      ? Array.from(
          { length: Math.max(0, (options.attempts ?? 4) - 1) },
          () => options.retryDelayMs ?? 500,
        )
      : CONTENT_READY_DELAYS_MS);

  for (let attempt = 0; attempt <= delaysMs.length; attempt += 1) {
    try {
      const response: unknown = await chrome.tabs.sendMessage(tabId, message);
      if (isAccepted(response)) {
        return true;
      }
    } catch {
      // The content script is not listening yet, or the document was unloaded.
    }

    const delayMs = delaysMs[attempt];
    if (delayMs !== undefined) {
      await wait(delayMs);
    }
  }

  return false;
}

function isAccepted(response: unknown): boolean {
  return (
    typeof response === "object" &&
    response !== null &&
    "accepted" in response &&
    (response as { accepted: unknown }).accepted === true
  );
}
