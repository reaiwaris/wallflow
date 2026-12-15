/**
 * 许可证 — the offline licence activation behind 设置 → 许可证.
 *
 * There is no server and no network call anywhere in this module: an activation
 * code is validated entirely on the device and the resulting record is stored in
 * the persisted `settings` slice. The same code therefore activates on any
 * install, which is the intended behaviour of a deterministic offline key (NOTES).
 *
 * ---------------------------------------------------------------- code format
 *
 *   WF-XXXX-XXXX-XXXX
 *
 * `WF` is the product prefix. The twelve symbols after it are Crockford base32 —
 * the alphabet is `0123456789ABCDEFGHJKMNPQRSTVWXYZ`, i.e. `I`, `L`, `O` and `U`
 * are excluded so a code cannot be mistyped as a different valid symbol. Input is
 * forgiving: case is ignored, `I`/`L` fold to `1`, `O` folds to `0`, and hyphens
 * or spaces are stripped before validation. The stored and displayed form is
 * always the canonical uppercase `WF-XXXX-XXXX-XXXX`.
 *
 * The first two groups (8 symbols) are the PAYLOAD. The last group (4 symbols)
 * is its CHECKSUM.
 *
 * --------------------------------------------------------- checksum algorithm
 *
 * Deterministic, documented and independent of the clock / device:
 *
 *   1. Take the 8 payload symbols as ASCII (`payload`) in their canonical
 *      uppercase base32 form.
 *   2. Hash them with 32-bit FNV-1a:
 *        h = 0x811C9DC5
 *        for each ASCII byte c: h = (h XOR c); h = h * 0x01000193 (mod 2^32)
 *      `Math.imul` performs the 32-bit multiply without floating-point drift.
 *   3. The checksum is the LOW 20 BITS of `h`, five bits per symbol, least
 *      significant bits first:
 *        symbol[i] = ALPHABET[(h >>> (i * 5)) & 0x1F]   for i = 0..3
 *
 * Worked example: payload = "ABCD1234" → hash → checksum = "NJJY", so the
 * complete code is `WF-ABCD-1234-NJJY`. Because the algorithm above is public and
 * secret-free, the checksum catches typos and malformed keys, not determined
 * forgery — a deterministic offline scheme cannot do more without a signing
 * secret, which is out of scope for this build (NOTES).
 *
 * The check is a pure function of the code, so the licence stored by an earlier
 * launch is re-validated on every read: a hand-edited or corrupted settings
 * value reports 未激活 instead of unlocking Pro.
 */
import { useStore, type Licence, type Settings } from '../store/state';

/**
 * Crockford base32: 32 symbols, no `I`, `L`, `O` or `U`. The order is part of
 * the checksum definition — do not reorder.
 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const PREFIX = 'WF';
/** Symbols after the prefix: two payload groups plus one checksum group. */
const PAYLOAD_CHARS = 8;
const CHECKSUM_CHARS = 4;
const GROUP_CHARS = 4;
const BODY_CHARS = PAYLOAD_CHARS + CHECKSUM_CHARS; // 12
const COMPACT_CHARS = PREFIX.length + BODY_CHARS; // 14
/** `WF-XXXX-XXXX-XXXX` — what 许可证 shows and what `activate()` stores. */
const CANONICAL_CHARS = COMPACT_CHARS + 3; // 17

/** FNV-1a 32-bit offset basis and prime (the checksum's only magic numbers). */
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
/** Low 20 bits of the hash are encoded, five per checksum symbol. */
const CHECKSUM_MASK = 0x1f;

/**
 * Why a code was refused:
 *
 *   empty    — nothing was typed
 *   format   — wrong prefix, length or symbol (not Crockford base32)
 *   checksum — well-shaped, but the last group does not match the payload
 */
export type ActivationError = 'empty' | 'format' | 'checksum';

/** What `activate()` reports to 许可证. */
export type ActivationResult =
  | { ok: true; licence: Licence }
  | { ok: false; reason: ActivationError };

type ParsedCode =
  | { ok: true; code: string }
  | { ok: false; reason: ActivationError };

/**
 * Fold one typed character to its canonical Crockford symbol, or `null` for a
 * separator that should simply disappear. Ambiguous glyphs are folded instead of
 * rejected because `I` / `L` / `O` never appear in the alphabet.
 */
function foldChar(raw: string): string | null {
  if (raw === '-' || raw === ' ' || raw === '\t' || raw === '\n' || raw === '\r') {
    return null;
  }
  if (raw === 'I' || raw === 'L') return '1';
  if (raw === 'O') return '0';
  return raw;
}

/**
 * Uppercase, fold ambiguous symbols, drop separators. The result may still be
 * the wrong length or contain a symbol outside `ALPHABET`; `parseCode` decides.
 */
function compactCode(input: string): string {
  let compact = '';
  for (const raw of String(input ?? '').toUpperCase()) {
    const folded = foldChar(raw);
    if (folded !== null) compact += folded;
  }
  return compact;
}

/** FNV-1a over the payload's ASCII bytes, as an unsigned 32-bit integer. */
function hashPayload(payload: string): number {
  let hash = FNV_OFFSET;
  for (let index = 0; index < payload.length; index += 1) {
    hash ^= payload.charCodeAt(index);
    // FNV-1a: multiply modulo 2^32 after every byte.
    hash = Math.imul(hash, FNV_PRIME);
  }
  return hash >>> 0;
}

/**
 * The 4-symbol checksum of an 8-symbol payload — the algorithm documented at the
 * top of this file. Exported so the activation path and any diagnostic tooling
 * agree on exactly one implementation.
 */
export function checksumFor(payload: string): string {
  const hash = hashPayload(payload);
  let checksum = '';
  for (let index = 0; index < CHECKSUM_CHARS; index += 1) {
    checksum += ALPHABET[(hash >>> (index * 5)) & CHECKSUM_MASK];
  }
  return checksum;
}

/** `WF-XXXX-XXXX-XXXX`, from a compact or already-formatted code body. */
function formatCode(body: string): string {
  return [
    PREFIX,
    body.slice(0, GROUP_CHARS),
    body.slice(GROUP_CHARS, GROUP_CHARS * 2),
    body.slice(GROUP_CHARS * 2),
  ].join('-');
}

/** Validate one code and return its canonical form, or the reason it failed. */
function parseCode(input: string): ParsedCode {
  const compact = compactCode(input);
  if (compact.length === 0) return { ok: false, reason: 'empty' };

  // Length and prefix are checked before the alphabet so a pasted URL or an
  // ordinary word gets the 格式 message instead of a checksum error.
  if (compact.length !== COMPACT_CHARS || !compact.startsWith(PREFIX)) {
    return { ok: false, reason: 'format' };
  }

  const body = compact.slice(PREFIX.length);
  for (const symbol of body) {
    if (!ALPHABET.includes(symbol)) return { ok: false, reason: 'format' };
  }

  const payload = body.slice(0, PAYLOAD_CHARS);
  const checksum = body.slice(PAYLOAD_CHARS);
  if (checksumFor(payload) !== checksum) {
    return { ok: false, reason: 'checksum' };
  }

  return { ok: true, code: formatCode(body) };
}

/** Whether a string is a complete, checksum-valid activation code. */
export function validateActivationCode(code: string): boolean {
  return parseCode(code).ok;
}

/**
 * The supported reader of the persisted licence.
 *
 * Pure and selector-friendly: it returns the very object stored in `settings`
 * when it is still valid, so a zustand selector can compare it by identity. A
 * record whose code no longer passes the offline check is reported as absent —
 * Pro is never granted from a corrupted or hand-edited value.
 */
export function licenceFromSettings(settings: Settings): Licence | null {
  const stored = settings.licence;
  if (!stored || stored.tier !== 'pro') return null;
  if (typeof stored.activatedAt !== 'number' || !Number.isFinite(stored.activatedAt)) {
    return null;
  }
  const parsed = parseCode(stored.code);
  // The stored form is always canonical: `activate()` writes the parsed code,
  // so a non-canonical record came from a hand edit or a foreign payload and is
  // not trusted.
  if (!parsed.ok || parsed.code !== stored.code) return null;
  return stored;
}

/** The live licence record, or null when the app is 未激活. */
export function readLicence(): Licence | null {
  return licenceFromSettings(useStore.getState().settings);
}

/**
 * Validate a typed code and, when it passes, persist Pro.
 *
 * Only the store's own settings action is used, so the record lands in the same
 * `settings` slice that every other preference uses and survives a restart
 * through zustand's AsyncStorage persistence. Nothing here is asynchronous and
 * nothing here touches the network.
 */
export function activate(code: string): ActivationResult {
  const parsed = parseCode(code);
  if (!parsed.ok) return parsed;

  const licence: Licence = {
    tier: 'pro',
    code: parsed.code,
    activatedAt: Date.now(),
  };
  useStore.getState().setSettings({ licence, licenseTier: 'pro' });
  return { ok: true, licence };
}

/**
 * Drop the activation. `licenseTier` is cleared with it so the legacy mirror can
 * never disagree with `licence`.
 */
export function deactivate(): void {
  useStore.getState().setSettings({ licence: null, licenseTier: 'free' });
}

/**
 * Premium gate for 光栅壁纸 — the one Pro feature of this build. The picker page
 * applies a live/parallax wallpaper, so reaching it requires an active licence.
 * `SettingsScreen` checks this before pushing Parallax and opens the Pro sheet
 * (with a route to 许可证) instead; the Parallax screen's apply handler must
 * consult it as well once that file is in scope (NOTES).
 */
export function canApplyLiveWallpaper(): boolean {
  return readLicence() !== null;
}

/* ------------------------------------------------------------ free ceilings */

/**
 * What the free tier may keep. The limits are enforced by the store's two add
 * actions (`addWallpapers` / `addRule` in src/store/state.ts), which consult
 * `licenceFromSettings` on every call — never the legacy `licenseTier` mirror.
 * Any valid activation removes both ceilings; deactivating restores them
 * without deleting anything already saved.
 */
export const FREE_PHOTO_LIMIT = 30;
export const FREE_RULE_LIMIT = 2;

/** The collection an add action was about to exceed. */
export type LimitReason = 'photoLimit' | 'ruleLimit';

/** The photo ceiling currently in force, or `null` once Pro lifts it. */
export function photoLimit(): number | null {
  return readLicence() === null ? FREE_PHOTO_LIMIT : null;
}

/** The rule ceiling currently in force, or `null` once Pro lifts it. */
export function ruleLimit(): number | null {
  return readLicence() === null ? FREE_RULE_LIMIT : null;
}

/**
 * Would adding `incoming` photos keep the library under the current ceiling?
 * A batch is admitted all-or-nothing, so the store refuses the whole import
 * instead of silently creating a partial library.
 */
export function canAddPhotos(currentCount: number, incoming: number = 1): boolean {
  const limit = photoLimit();
  return limit === null || currentCount + Math.max(0, incoming) <= limit;
}

/** Would one more rule still fit under the current ceiling? */
export function canAddRule(currentRuleCount: number): boolean {
  const limit = ruleLimit();
  return limit === null || currentRuleCount < limit;
}

/**
 * Ask 设置 to open 许可证 as soon as it is focused. The limit sheet's 去激活
 * button navigates to 设置 and leaves this note behind; 设置 consumes it once so
 * an ordinary visit to the settings list still lands on the list.
 */
let licenceSheetRequested = false;

export function requestLicenceSheet(): void {
  licenceSheetRequested = true;
}

/** Take the pending request, if any. Returns true exactly once per request. */
export function consumeLicenceSheetRequest(): boolean {
  const requested = licenceSheetRequested;
  licenceSheetRequested = false;
  return requested;
}

/** Longest accepted typed value: canonical form plus room for stray separators. */
export const MAX_CODE_INPUT = CANONICAL_CHARS + 6; // 23

/** What 许可证 shows when the offline check fails, keyed by failure reason. */
export const ACTIVATION_ERROR_COPY: Readonly<Record<ActivationError, string>> = {
  empty: '请输入许可证密钥',
  format: '格式应为 WF-XXXX-XXXX-XXXX',
  checksum: '校验失败，请检查密钥',
};
