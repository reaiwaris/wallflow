/**
 * In-app update check.
 *
 * The app checks the latest published release on one of its two mirrors:
 *
 *   zh → Gitee  https://gitee.com/api/v5/repos/warisablimit/wallflow/releases
 *   en → GitHub https://api.github.com/repos/reaiwaris/wallflow/releases
 *
 * Both endpoints answer with a release object. The fields this module reads
 * are `tag_name`, `name`, `body`, `published_at` and the first `.apk` entry in
 * `assets` (`name` + `browser_download_url`). GitHub needs a User-Agent and
 * asks for the `application/vnd.github+json` media type; Gitee does not.
 *
 * The current version comes from the app's package.json, which is also the
 * version the About / app card show, so a release notes check can never drift
 * from the shipped version. Versions are compared as major.minor.patch;
 * a leading `v` and a pre-release / build suffix are ignored for the ordering.
 *
 * `checkForUpdate` never throws. Every failure — offline, timeout, HTTP error,
 * malformed payload — resolves the same failure shape the UI shows as
 * 网络不可用, with `current` still filled in so the caller can display it.
 * The request is aborted after 10 seconds so a dead connection cannot leave
 * the Settings row stuck on 检测中.
 */
import { version as packageVersion } from '../../package.json';

export type UpdateLanguage = 'zh' | 'en';

export type UpdateResult = {
  available: boolean;
  latest: string;
  current: string;
  notes: string;
  url: string;
  publishedAt: string;
  error?: string;
};

const GITEE_LATEST =
  'https://gitee.com/api/v5/repos/warisablimit/wallflow/releases';
const GITHUB_LATEST =
  'https://api.github.com/repos/reaiwaris/wallflow/releases';

/** How long one check may take before AbortController cancels it. */
const TIMEOUT_MS = 10_000;

/** The message the Settings row renders for every failed check. */
const NETWORK_ERROR = '网络不可用';

/** The version this build reports to the user. */
const CURRENT_VERSION = String(packageVersion).replace(/^v/i, '').trim();

type ParsedVersion = [number, number, number];

/**
 * major.minor.patch from a tag / package version. Missing minor / patch count
 * as 0, and any pre-release or build metadata is ignored for ordering.
 */
function parseVersion(value: string): ParsedVersion | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/i.exec(value.trim());
  if (!match) return null;
  return [
    Number(match[1]),
    Number(match[2] ?? 0),
    Number(match[3] ?? 0),
  ];
}

/** True only when `latest` is a strictly newer semver than `current`. */
function isNewerVersion(latest: string, current: string): boolean {
  const next = parseVersion(latest);
  const prev = parseVersion(current);
  if (!next || !prev) return false;
  for (let index = 0; index < 3; index += 1) {
    if (next[index] !== prev[index]) return next[index] > prev[index];
  }
  return false;
}

/** The failure shape: no throw, no version claim, current still known. */
function failure(): UpdateResult {
  return {
    available: false,
    latest: '',
    current: CURRENT_VERSION,
    notes: '',
    url: '',
    publishedAt: '',
    error: NETWORK_ERROR,
  };
}

/** The download URL of the first `.apk` asset, or '' when there is none. */
function findApkUrl(release: Record<string, unknown>): string {
  const assets = release.assets;
  if (!Array.isArray(assets)) return '';
  for (const asset of assets) {
    if (!asset || typeof asset !== 'object') continue;
    const fields = asset as Record<string, unknown>;
    const name = typeof fields.name === 'string' ? fields.name : '';
    if (!name.toLowerCase().endsWith('.apk')) continue;
    if (typeof fields.browser_download_url === 'string') {
      return fields.browser_download_url;
    }
    // Gitee has historically also exposed `download_url` on some assets.
    if (typeof fields.download_url === 'string') return fields.download_url;
  }
  return '';
}

/**
 * Releases come back as a LIST, not a single object. Both hosts return []
 * (or an object in some Gitee variants), and our only release is a
 * pre-release — /releases/latest ignores those and answers 404, which is
 * exactly what happened before this fix. Pick the first non-draft entry.
 */
function pickRelease(payload: unknown): Record<string, unknown> | null {
  const list = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object'
      ? [payload]
      : [];

  /*
   * The two hosts do not agree on ordering: GitHub returns newest first, Gitee
   * returns OLDEST first (v0.1.0 ahead of v1.0.3). Taking the first non-draft
   * entry therefore reported "0.1.0" to every Chinese user and never offered an
   * update. Pick the highest version instead of trusting the array order.
   */
  let best: Record<string, unknown> | null = null;
  let bestVersion: ParsedVersion | null = null;
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const release = entry as Record<string, unknown>;
    if (release.draft === true) continue;
    const tag = typeof release.tag_name === 'string' ? release.tag_name : '';
    const version = parseVersion(tag);
    if (!version) continue;
    if (!bestVersion || compareVersion(version, bestVersion) > 0) {
      best = release;
      bestVersion = version;
    }
  }
  return best;
}

/** Lexicographic major.minor.patch comparison: 1 when a > b. */
function compareVersion(a: ParsedVersion, b: ParsedVersion): number {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

/** Turn one release payload into the result, or the failure shape. */
function parseRelease(payload: unknown): UpdateResult {
  const release = pickRelease(payload);
  if (!release) return failure();
  const tag = typeof release.tag_name === 'string' ? release.tag_name : '';
  const latest = tag.replace(/^v/i, '').trim();
  if (!latest) return failure();

  const body = typeof release.body === 'string' ? release.body : '';
  const name = typeof release.name === 'string' ? release.name : '';
  const publishedAt =
    typeof release.published_at === 'string' ? release.published_at : '';
  const url = findApkUrl(release);

  return {
    available: isNewerVersion(latest, CURRENT_VERSION),
    latest,
    current: CURRENT_VERSION,
    // A release without a body still has its title; use it as a fallback so
    // the update sheet never opens completely empty.
    notes: body.trim() ? body : name,
    url,
    publishedAt,
  };
}

/** The one network call of this module. Always settles; never throws. */
async function fetchLatest(language: UpdateLanguage): Promise<UpdateResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const headers: Record<string, string> =
      language === 'en'
        ? {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'WallFlow-UpdateChecker',
          }
        : { Accept: 'application/json' };

    const response = await fetch(
      language === 'en' ? GITHUB_LATEST : GITEE_LATEST,
      { headers, signal: controller.signal },
    );
    if (!response.ok) return failure();
    const payload: unknown = await response.json();
    return parseRelease(payload);
  } catch {
    // Offline, DNS / TLS failure, timeout, or a non-JSON error page — all land
    // on the one message the UI has for "try again later".
    return failure();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check the latest release for the active language. zh reads the Gitee mirror,
 * en the GitHub mirror. The returned promise always resolves.
 */
export async function checkForUpdate(
  language: UpdateLanguage,
): Promise<UpdateResult> {
  try {
    return await fetchLatest(language);
  } catch {
    return failure();
  }
}

/** The version the app compares against (exposed for tests / diagnostics). */
export const CURRENT_APP_VERSION = CURRENT_VERSION;

export default checkForUpdate;
