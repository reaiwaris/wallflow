import { AppState, NativeModules, Platform, type AppStateStatus } from 'react-native';

import {
  activeRule,
  canFire,
  commitRulePick,
  fireSlotFor,
  INTERVAL_TOLERANCE,
  intervalMinutesFor,
  nextForRule,
  noteApplied,
  type RulePick,
} from '../store/ruleEngine';
import {
  readScheduledRules,
  startBackgroundService,
  stopBackgroundService,
  syncBackgroundRules,
  type ScheduledRule,
} from '../native/rules';
import {
  readSavedFraming,
  subscribeApplied,
  wallpaper as wallpaperBridge,
  type WallpaperAppliedEvent,
  type WallpaperApplyResult,
  type WallpaperTarget,
} from '../native/wallpaper';
import { useStore, type Rule, type Screen, type Wallpaper } from '../store/state';

export type LogKind = 'rule' | 'manual' | 'skipped';

export type LogEntry = {
  kind: LogKind;
  text: string;
  at: number;
};

/** Why a rule did (not) run — the rule detail screen turns this into a toast. */
export type RunOutcome = {
  ok: boolean;
  reason?: 'no-rule' | 'no-image' | 'write-failed' | 'cooldown' | 'busy';
  /** Human-readable reason; a native failure keeps its real message here. */
  error?: string;
};

const log: LogEntry[] = [];
const listeners = new Set<() => void>();

/** Minimum gap between two automatic switches, whatever the trigger says. */
const COOLDOWN_MS = 60_000;
const TICK_MS = 30_000;

let timer: ReturnType<typeof setInterval> | null = null;
let subscription: { remove: () => void } | null = null;
/**
 * The `WallflowWallpaperApplied` device-event subscription. Kept apart from
 * [subscription] (the AppState listener) so `stopScheduler` can drop both, and
 * so a native event can never be mistaken for an app-state change.
 */
let appliedSubscription: (() => void) | null = null;
let storeSubscription: (() => void) | null = null;
let lastRunAt = 0;

/**
 * `RuleRunner`'s native status method, as `WallpaperModule` exposes it on
 * Android: the last 50 attempt lines of the background engine's in-process ring
 * buffer, newest first. Optional on purpose — a module that predates the method
 * (or the iOS build) has no log to show, and the status surface must still
 * render.
 */
type RuleLogModule = {
  getRuleLog?: () => Promise<unknown> | unknown;
};

const nativeModule = NativeModules.WallpaperModule as RuleLogModule | undefined;

/** The ring buffer keeps 50 lines; never ask for more than that. */
const NATIVE_LOG_LIMIT = 50;

/**
 * Last successful apply per rule in this app session — the scheduler's own
 * mirror of the persisted `ruleFires.lastFireAt`, so the gates below do not
 * depend on reading the store and a fire cannot be missed by a rehydration.
 * See `lastFireAtFor()`.
 */
const lastAppliedAt = new Map<string, number>();

/**
 * One apply at a time. A tick and the "立即执行一次" button must never race the
 * same pick: both would read the same cursor, write the same image, and then
 * commit the same step twice.
 */
let running = false;

/** Guards against stacking native syncs while one is already in flight. */
let resyncing = false;
let resyncQueued = false;
/** Set by `resync({ report: true })`: put the resulting schedule in the log. */
let resyncReport = false;

function record(entry: LogEntry) {
  log.unshift(entry);
  if (log.length > 60) log.pop();
  listeners.forEach((notify) => notify());
}

/** A thrown value → the most useful one-line reason we can put in the log. */
function failureReason(error: unknown): string {
  if (error instanceof Error) {
    return error.message.trim() || error.name || '未知错误';
  }
  if (typeof error === 'string' && error.trim()) return error.trim();
  return '未知错误';
}

export function subscribeLog(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function readLog(): LogEntry[] {
  return log;
}

/**
 * One `WallflowWallpaperApplied` event: the **native** engine (a rule alarm, a
 * screen-off / unlock broadcast or the keeper's service tick) wrote a wallpaper
 * while this app is running.
 *
 * Up to now the store only moved when JS itself called `setCurrent` after a
 * write, so a background apply left the home card and the "next" preview on the
 * old pair. This is that missing update:
 *
 *  - `setCurrent(imageId, target)` writes the real surface(s) the native side
 *    touched; it is idempotent, so a write JS also saw (or a repeated event)
 *    leaves the store value unchanged.
 *  - the same turn is put into the in-memory log as a `rule` entry, like any
 *    other automatic fire.
 *  - `lastAppliedAt` / `lastRunAt` are refreshed, so the foreground tick's
 *    interval gate and shared cooldown treat the native write as the fire it
 *    was instead of immediately applying a second wallpaper on top of it.
 *
 * The persisted `ruleFires` bookkeeping is deliberately left alone: the native
 * engine keeps its own copy in SharedPreferences, and writing a guessed slot
 * from here could swallow a scheduled fire the native side has not run yet.
 */
function handleNativeApplied(event: WallpaperAppliedEvent): void {
  const state = useStore.getState();

  // A still wallpaper actually reached the surface. The 光栅 live wallpaper is
  // no longer what is playing, so the parallax rule must not stay active and be
  // re-pushed over the new image. Do this first so an apply of an image this
  // store no longer knows still ends the parallax rule.
  state.deactivateParallaxRules();

  // The store must mirror what the native side REALLY wrote, not only entries
  // the library can render: the source of truth is the event's imageId and
  // target. Updating it unconditionally also covers the cold-start race where
  // the event lands before the library has hydrated (the id then resolves to
  // the real wallpaper as soon as it does), instead of silently keeping the
  // old pair.
  state.setCurrent(event.imageId, event.target);

  // Keep the JS rotation in step with the write the native runner already
  // committed, so `peekNext()` previews the *following* image and a later
  // foreground pick cannot repeat the one that just went to the wallpaper.
  const rule = state.rules.find((entry) => entry.id === event.ruleId);
  if (rule) {
    if (event.target !== 'home') noteApplied(rule, 'lock', event.imageId);
    if (event.target !== 'lock') noteApplied(rule, 'home', event.imageId);
  }

  // The log line is cosmetic: an image the library no longer holds (or has not
  // hydrated yet) still gets its event recorded, by id, instead of being lost.
  const wallpaper = state.wallpapers.find((entry) => entry.id === event.imageId);
  const ruleName = rule?.name?.trim();
  const screenLabel =
    event.target === 'lock' ? '锁屏' : event.target === 'home' ? '主屏' : '锁屏和主屏';
  record({
    kind: 'rule',
    text: `${ruleName || event.ruleId || '后台规则'}：已切换${screenLabel}壁纸（${
      wallpaper?.title ?? event.imageId
    }）`,
    at: event.at,
  });

  if (event.ruleId) lastAppliedAt.set(event.ruleId, event.at);
  lastRunAt = event.at;
}

/**
 * The native attempt lines of one `WallpaperModule.getRuleLog` reply.
 *
 * The Kotlin contract is `getRuleLog(): Promise<Array<string>>` (newest first),
 * but a module that wraps the array in `{ lines: [...] }` is accepted too, and
 * anything else degrades to an empty list instead of throwing.
 */
function nativeLogLines(payload: unknown): string[] {
  const list = Array.isArray(payload)
    ? payload
    : isLogEnvelope(payload)
      ? payload.lines
      : [];
  return list.filter(
    (line): line is string => typeof line === 'string' && line.length > 0
  );
}

function isLogEnvelope(value: unknown): value is { lines: unknown[] } {
  if (typeof value !== 'object' || value === null) return false;
  return Array.isArray((value as { lines?: unknown }).lines);
}

/**
 * The last [limit] attempt lines the background engine logged while the JS
 * runtime was not alive, newest first.
 *
 * A scheduled fire runs in `RuleRunner` with no React Native runtime, so it can
 * never reach the in-memory `log` above; the engine keeps a 50 line ring buffer
 * instead and `WallpaperModule.getRuleLog` exposes it. Each line has the shape
 * `rule=<id> trigger=<kind> source=<alarm|backstop|retry|screen-off|unlock>
 * result=<ok|failed|skipped> next=<clock/epoch> [image=<id>] [detail=…]`, which
 * is what makes "the rule did not fire" debuggable from the app.
 *
 * Resolves `[]` on iOS, on a module that predates `getRuleLog`, and on any
 * bridge error: the status surface must always render.
 */
export async function readNativeStatus(
  limit: number = NATIVE_LOG_LIMIT
): Promise<string[]> {
  const requested = Math.trunc(limit);
  const max = Number.isFinite(requested)
    ? Math.max(0, Math.min(requested, NATIVE_LOG_LIMIT))
    : NATIVE_LOG_LIMIT;
  if (max === 0 || Platform.OS !== 'android') return [];

  const bridge = nativeModule;
  if (typeof bridge?.getRuleLog !== 'function') return [];

  try {
    return nativeLogLines(await bridge.getRuleLog()).slice(0, max);
  } catch {
    return [];
  }
}

/**
 * A fire time that reads well inside one Logs row: `12-13 08:00`.
 *
 * `at <= 0` means the rule is event driven (`screen` / `unlock`), so it has no
 * alarm at all — that is worth showing instead of an epoch of zeros.
 */
function clockLabel(at: number): string {
  if (!(at > 0)) return '事件触发';
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes()
  )}`;
}

/** The soonest armed fire time, or 0 when every rule is event driven. */
function soonestOf(rules: readonly ScheduledRule[]): number {
  return rules.reduce(
    (soonest, rule) =>
      rule.at > 0 && (soonest === 0 || rule.at < soonest) ? rule.at : soonest,
    0
  );
}

/** One Logs line describing the native schedule. */
function scheduledText(
  rules: readonly ScheduledRule[],
  source: 'native' | 'plan',
  error: string | null
): string {
  const from = source === 'native' ? 'AlarmManager' : 'JS 计划';
  if (error) return `原生排程读取失败（${from}）：${error}`;
  if (rules.length === 0) return `原生排程：没有已注册的闹钟（${from}）`;
  const next = soonestOf(rules);
  const head = `原生排程 ${rules.length} 个规则`;
  const tail = next > 0 ? ` · 下一个 ${clockLabel(next)}` : ' · 均为事件触发';
  const list = rules
    .slice(0, 2)
    .map((rule) => `${rule.id}@${clockLabel(rule.at)}`)
    .join('，');
  return `${head}${tail} · ${list}${rules.length > 2 ? '…' : ''}`;
}

/** Last schedule fingerprint written to the log; avoids a line per resync. */
let scheduledPublished = false;
let scheduledKey = '';
/** Guards against an older async refresh overwriting a newer one. */
let scheduledRefresh = 0;

/**
 * Surface what Android actually has armed in the Logs screen.
 *
 * The Logs screen renders [readLog], and until now it only knew about applies
 * the JS scheduler did while the app was alive — the native schedule (the thing
 * that is supposed to work with the app closed) was invisible. This puts one
 * `原生排程 …` line there whenever the schedule really changed: how many rules
 * are armed, when the next alarm is and where that answer came from
 * (`getScheduledRules` on the native side, or the plan JS pushed).
 *
 * Deduplicated by a fingerprint of `source|id@at/interval`, so an app start and
 * the rule change that follows it do not produce two identical lines. Never
 * rejects: the status surface must always render.
 */
async function publishScheduledRules(): Promise<void> {
  if (Platform.OS !== 'android') return;

  const token = ++scheduledRefresh;
  try {
    const report = await readScheduledRules();
    // A newer refresh already landed: drop this (older) answer.
    if (token !== scheduledRefresh) return;

    const key = `${report.source}|${report.rules
      .map((rule) => `${rule.id}@${rule.at}/${rule.interval}`)
      .sort()
      .join('|')}`;
    if (scheduledPublished && key === scheduledKey) return;
    scheduledPublished = true;
    scheduledKey = key;

    record({
      kind: 'rule',
      text: scheduledText(report.rules, report.source, report.error),
      at: Date.now(),
    });
  } catch (error) {
    record({
      kind: 'skipped',
      text: `原生排程读取失败（${failureReason(error)}）`,
      at: Date.now(),
    });
  }
}

function minutesOfDay(date: Date): number {
  return date.getHours() * 60 + date.getMinutes();
}

/** The wall-clock minute a daily rule aims at (`config.at`, default 08:00). */
function dailyTargetMinute(rule: Rule): number {
  const config = rule.config as Record<string, unknown>;
  const [hour, minute] = String(config.at ?? '08:00')
    .split(':')
    .map(Number);
  return (
    (Number.isFinite(hour) ? hour : 8) * 60 +
    (Number.isFinite(minute) ? minute : 0)
  );
}

/**
 * The window is two minutes wide so a 30s tick always lands inside it; the
 * daily-slot gate (not the window) makes the first tick the only one that runs.
 */
function dailyWindowOpen(rule: Rule, now: Date): boolean {
  if (rule.trigger !== 'daily') return false;
  const target = dailyTargetMinute(rule);
  const nowMin = minutesOfDay(now);
  return nowMin >= target && nowMin < target + 2;
}

/**
 * Trigger kinds that only fire from an Android screen broadcast.
 *
 * `screen` is applied by the native receiver on ACTION_SCREEN_OFF and `unlock`
 * on ACTION_USER_PRESENT; JS never applies them, so the foreground tick skips
 * them entirely.
 */
const WAKE_TRIGGERS: readonly string[] = ['screen', 'unlock'];

/**
 * Whether [rule] is a wake rule.
 *
 * `unlock` is still an editor-only kind (it is not part of the store's `Rule`
 * union), so it is matched by value: when the union grows one day this keeps
 * working without a rewrite.
 */
function isWakeRule(rule: Rule): boolean {
  return WAKE_TRIGGERS.includes(rule.trigger);
}

/**
 * The latest fire JS knows about for [rule]: the persisted bookkeeping in the
 * store plus this session's applies.
 *
 * Android's receiver keeps its own copy in SharedPreferences while the app is
 * dead, which JS cannot read; this value is therefore a floor, never an oracle.
 * That is enough for the job it does — it can only delay a foreground apply, so
 * the app can never fire *earlier* than the native gate would.
 */
function lastFireAtFor(rule: Rule): number {
  const stored = useStore.getState().ruleFires?.[rule.id]?.lastFireAt ?? 0;
  return Math.max(stored, lastAppliedAt.get(rule.id) ?? 0);
}

/**
 * Per-rule `lastFireAt` gate, native parity: an interval rule may fire at most
 * 10% early (`INTERVAL_TOLERANCE`), the same tolerance the alarm path gives
 * itself. A tick therefore never re-applies a rule JS has already seen fire —
 * from this scheduler, a manual run, or the persisted store read at startup.
 *
 * Daily / weekday rules are gated by their daily slot instead (see `canFire`).
 * Wake rules are not part of this path at all — Android applies them from its
 * own screen broadcast.
 */
function intervalGateOpen(rule: Rule, now: number): boolean {
  if (rule.trigger !== 'interval') return true;
  const interval = intervalMinutesFor(rule) * 60_000;
  const last = lastFireAtFor(rule);
  return last <= 0 || now - last >= interval * INTERVAL_TOLERANCE;
}

/**
 * Trigger gate for the 30s tick. Only the kinds the tick owns are evaluated:
 * `screen` / `unlock` belong to Android's screen receiver, so a foreground
 * resume can never rotate them.
 */
function conditionMet(rule: Rule, now: Date): boolean {
  const fire = useStore.getState().ruleFires?.[rule.id];

  switch (rule.trigger) {
    case 'interval':
      // Same 90% interval gate the native alarm path uses, measured from the
      // persisted last fire so restarting the app does not restart the clock.
      return intervalGateOpen(rule, now.getTime());
    case 'daily':
      // A 2-minute window is hit by several 30s ticks; the slot gate makes the
      // first one the only one that runs.
      return dailyWindowOpen(rule, now) && canFire(rule, fire, now.getTime());
    default:
      // `screen` / `unlock` fire from Android's screen broadcast only.
      return false;
  }
}

/** Write one wallpaper, optionally with the framing the preview saved for it. */
async function writeWallpaper(
  wallpaper: Wallpaper,
  target: WallpaperTarget,
  framed: boolean
): Promise<WallpaperApplyResult> {
  const framing = framed ? await readSavedFraming(wallpaper.id) : null;
  return wallpaperBridge.applyDetailed(wallpaper.uri, target, framing ?? undefined);
}

/**
 * Apply a pick to the phone, screen by screen.
 *
 * Lock and home may now carry different images (a sequence pairs `lock[i]` with
 * `home[i]`), so each screen is written on its own — except when both resolved
 * to the same image, where one `both` write does the job. A failure returns
 * before any cursor moves.
 */
async function applyPick(
  pick: RulePick,
  framed: boolean
): Promise<{ ok: true } | { ok: false; error: string }> {
  const byId = new Map(
    useStore.getState().wallpapers.map((entry) => [entry.id, entry] as const)
  );
  const applies: { screen: Screen; wallpaper: Wallpaper }[] = [];

  for (const screen of pick.screens) {
    const id = pick.ids[screen];
    if (!id) return { ok: false, error: '没有可执行的图片' };
    const wallpaper = byId.get(id);
    if (!wallpaper) return { ok: false, error: '图片已丢失' };
    if (!wallpaper.uri.trim()) return { ok: false, error: '图片地址为空' };
    applies.push({ screen, wallpaper });
  }

  const [first, second] = applies;
  if (first && second && first.wallpaper.id === second.wallpaper.id) {
    const result = await writeWallpaper(first.wallpaper, 'both', framed);
    return result.ok
      ? { ok: true }
      : { ok: false, error: result.error?.trim() || '写入壁纸失败' };
  }

  for (const entry of applies) {
    const result = await writeWallpaper(entry.wallpaper, entry.screen, framed);
    if (!result.ok) {
      return { ok: false, error: result.error?.trim() || '写入壁纸失败' };
    }
  }
  return { ok: true };
}

/**
 * One rotation of one rule.
 *
 * Order matters: gate → pick (no cursor movement) → native write → commit →
 * record the fire. A failed write returns before the commit, so the cursor
 * stays put and the *same* image is retried instead of being skipped.
 */
async function runOnce(
  rule: Rule,
  source: LogKind,
  options: { force?: boolean; framed?: boolean } = {}
): Promise<RunOutcome> {
  if (running) {
    // Another apply (a tick or a double tap) is in flight. Log it: the hero
    // card reads the newest log entry to decide whether anything moved.
    const text = `${rule.name}：正在执行`;
    record({ kind: 'skipped', text, at: Date.now() });
    return { ok: false, reason: 'busy', error: '正在执行' };
  }
  running = true;

  try {
    if (!options.force) {
      const fire = useStore.getState().ruleFires?.[rule.id];
      if (!canFire(rule, fire, Date.now())) {
        return { ok: false, reason: 'cooldown', error: '距离上次执行太近' };
      }
    }

    const available = new Set(
      useStore.getState().wallpapers.map((entry) => entry.id)
    );
    const pick = nextForRule(rule, (id) => available.has(id));
    if (!pick) {
      const text = `${rule.name}：没有可用图片`;
      record({ kind: 'skipped', text, at: Date.now() });
      return { ok: false, reason: 'no-image', error: text };
    }

    const result = await applyPick(pick, options.framed === true);
    if (!result.ok) {
      const text = `${rule.name}：写入壁纸失败（${result.error}）`;
      record({ kind: 'skipped', text, at: Date.now() });
      return { ok: false, reason: 'write-failed', error: result.error };
    }

    // Success: this is the only place the rotation advances.
    commitRulePick(pick);

    const state = useStore.getState();
    pick.screens.forEach((screen) => {
      const id = pick.ids[screen];
      if (id) state.setCurrent(id, screen);
    });

    const at = Date.now();
    const firedAt = new Date(at);
    /*
     * Manual runs bypass the gate, but the fire they performed still counts:
     * an interval rule restarts its countdown, and a manual run *inside* the
     * daily window consumes that slot so the next tick cannot double-fire.
     * Outside the window the slot stays null, so tapping "立即执行一次" at
     * 07:59 does not swallow the 08:00 scheduled fire.
     */
    state.markRuleFired(
      rule.id,
      at,
      dailyWindowOpen(rule, firedAt) ? fireSlotFor(rule, firedAt) : null
    );
    // Mirror the persisted fire in memory before anything can read it again: a
    // tick, a wake or a manual tap on the same rule sees this immediately.
    lastAppliedAt.set(rule.id, at);
    lastRunAt = at;
    record({ kind: source, text: rule.name, at });
    return { ok: true };
  } finally {
    running = false;
  }
}

/**
 * Runs the active rule now — the shared "hero shuffle" entry point.
 *
 * Manual runs bypass the trigger gate (the user asked for this one), but they
 * do record the fire, so an interval / daily trigger will not immediately fire
 * again on top of it.
 */
export async function runNow(): Promise<void> {
  const rule = activeRule(useStore.getState().rules);
  if (!rule) {
    record({ kind: 'skipped', text: '没有可执行的规则', at: Date.now() });
    return;
  }
  try {
    // runOnce awaits the native write and records its failure reason itself.
    await runOnce(rule, 'manual', { force: true, framed: true });
  } catch (error) {
    record({
      kind: 'skipped',
      text: `${rule.name}：执行失败（${failureReason(error)}）`,
      at: Date.now(),
    });
  }
}

/**
 * Runs one specific rule now — the rule detail screen's "立即执行一次".
 *
 * Unlike `runNow()` this does not depend on the rule being the first active one
 * (every shipped rule starts inactive), and it reports the exact outcome so the
 * screen can show the real reason instead of a generic failure.
 */
export async function runRuleNow(ruleId: string): Promise<RunOutcome> {
  const rule = useStore.getState().rules.find((entry) => entry.id === ruleId);
  if (!rule) {
    return { ok: false, reason: 'no-rule', error: '没有可执行的规则' };
  }

  try {
    return await runOnce(rule, 'manual', { force: true, framed: true });
  } catch (error) {
    const reason = failureReason(error);
    record({
      kind: 'skipped',
      text: `${rule.name}：执行失败（${reason}）`,
      at: Date.now(),
    });
    return { ok: false, reason: 'write-failed', error: reason };
  }
}

/** Run one rule on behalf of an automatic trigger, logging a failure. */
function runAutomatic(rule: Rule): void {
  runOnce(rule, 'rule').catch((error: unknown) => {
    record({
      kind: 'skipped',
      text: `${rule.name}：执行失败（${failureReason(error)}）`,
      at: Date.now(),
    });
  });
}

/**
 * The 30s foreground tick: interval / daily rules whose gate is open.
 *
 * The per-rule `lastFireAt` gate (90% of the interval, see `conditionMet`) is
 * what keeps this from double-applying a rule Android's alarm just fired.
 * `screen` / `unlock` rules are deliberately not part of the tick: Android's
 * screen-off / unlock receiver owns them, so opening or resuming the app never
 * rotates one.
 */
function tick() {
  if (AppState.currentState !== 'active') return;
  if (running) return;
  if (Date.now() - lastRunAt < COOLDOWN_MS) return;

  const now = new Date();
  const rules = useStore.getState().rules;
  const rule = rules.find(
    (entry) => entry.active && !isWakeRule(entry) && conditionMet(entry, now)
  );
  if (!rule) return;
  runAutomatic(rule);
}

/**
 * Push the whole rule set to Android's AlarmManager scheduler.
 *
 * The foreground tick above only works while the app is alive; `syncRules`
 * mirrors the same rules into SharedPreferences so they also fire from the
 * background. It runs on every rule / wallpaper change and on app state
 * changes (framing is saved outside the store, so backgrounding the app is the
 * last chance to pick it up). Failures are swallowed: background scheduling is
 * best-effort and must never break the UI.
 *
 * `report` asks for the resulting native schedule to be put into the Logs
 * screen ([publishScheduledRules]). Only a *schedule rewrite* asks for it — the
 * app start and a rule change — so an ordinary foreground / background
 * transition does not add a line for a schedule that did not change.
 */
export function resync(options: { report?: boolean } = {}): void {
  if (options.report) resyncReport = true;

  if (resyncing) {
    // A change landed mid-sync; run once more when the current sync finishes.
    resyncQueued = true;
    return;
  }

  resyncing = true;
  const run = async () => {
    try {
      await syncBackgroundRules();
      if (resyncReport) {
        resyncReport = false;
        await publishScheduledRules();
      }
    } finally {
      resyncing = false;
      if (resyncQueued) {
        resyncQueued = false;
        resync();
      }
    }
  };
  run().catch(() => {});
}

/**
 * Start `WallflowService` while at least one rule is active, stop it once the
 * last active rule is gone.
 *
 * The keeper is what lets an alarm re-arm itself after the task is swiped away,
 * so it must follow the rule set exactly. Both bridge calls are best-effort and
 * swallow their own failures; a module that predates the keeper makes them
 * resolve `false` without throwing.
 */
function syncBackgroundService(rules: readonly Rule[]): void {
  if (rules.some((rule) => rule.active)) {
    startBackgroundService().catch(() => {});
  } else {
    stopBackgroundService().catch(() => {});
  }
}

/**
 * A parallax rule applies a live wallpaper, not one of its still images, so
 * nothing in the normal rotation path moves the "current" ids for it. Mirror
 * its first photo into the store whenever the rule is (or becomes) active:
 * that is what the home card thumbnail and the next preview read.
 *
 * This is intentionally not `setCurrent`: that action means a normal still
 * image was applied and switches active parallax rules off.
 */
function syncParallaxCurrent(): void {
  const state = useStore.getState();
  const rule = state.rules.find(
    (entry) => entry.active && entry.trigger === 'parallax'
  );
  if (rule) state.showParallaxCurrent(rule.id);
}

export function startScheduler(): () => void {
  stopScheduler();

  // Bridge the native engine's writes into the store: an alarm / screen-off /
  // service-tick apply happens while JS is alive but did not start it, so
  // without this the home card and the "next" preview keep the old pair.
  appliedSubscription = subscribeApplied(handleNativeApplied);

  const onAppState = (next: AppStateStatus) => {
    if (next === 'active') {
      // Only the clock rules belong to the foreground: a resume must never
      // apply a `screen` / `unlock` rule (those are Android's screen-off /
      // unlock broadcasts only). This tick just catches an interval / daily
      // rule that came due while the app was in the background.
      tick();
      // A foreground visit is also the only moment Android is guaranteed to let
      // the keeper's foreground service start (API 31+), so re-assert it here
      // instead of only when a rule changed.
      syncBackgroundService(useStore.getState().rules);
    }
    // Every foreground / background transition re-pushes the rules: framing is
    // saved outside the store, so backgrounding is the last chance to pick it up.
    resync();
  };

  subscription = AppState.addEventListener('change', onAppState);
  timer = setInterval(tick, TICK_MS);

  /*
   * Every rule change reaches AlarmManager. `setRuleActive` (toggling a rule in
   * the rules screen) and every editor save replace the `rules` array, so the
   * reference check below catches a toggle, a timing change, an image edit and a
   * delete alike — and `syncBackgroundRules` sends the whole set, which is how a
   * deleted / disabled rule has its alarm cancelled. `report` puts the resulting
   * native schedule into the Logs screen.
   */
  /*
   * zustand only hands the previous state to a listener when the store is
   * created with `subscribeWithSelector`. This store is not, so the old
   * `(state, previous)` signature always received `undefined` as `previous`
   * and threw on `previous.rules` — inside a listener React swallows that, so
   * toggling a rule silently never reached AlarmManager. Compare a signature
   * instead, which works with a plain `subscribe(listener)`.
   */
  let lastRuleSignature = JSON.stringify(useStore.getState().rules);
  storeSubscription = useStore.subscribe((state) => {
    const signature = JSON.stringify(state.rules);
    if (signature === lastRuleSignature) return;
    lastRuleSignature = signature;
    // A newly enabled (or edited) parallax rule must move the current photo
    // before the native push applies its live wallpaper.
    syncParallaxCurrent();
    resync({ report: true });
    syncBackgroundService(state.rules);
  });

  // A persisted active parallax rule may predate the current ids being kept in
  // step (or this is a cold start after a native apply): mirror its first photo
  // before the native push runs.
  syncParallaxCurrent();

  // Arm everything the store already had as the app comes up: this is the "push
  // on every app start" that makes the native schedule match the UI. It also
  // logs `[WallflowRule] scheduled N rules, next at …` and puts the resulting
  // native schedule into the Logs screen.
  resync({ report: true });

  // Keep the native keeper running while any rule is active. Starting it here,
  // while the app is in the foreground, is also the only moment Android lets a
  // foreground service be started on API 31+.
  syncBackgroundService(useStore.getState().rules);

  return stopScheduler;
}

export function stopScheduler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  subscription?.remove();
  subscription = null;
  appliedSubscription?.();
  appliedSubscription = null;
  storeSubscription?.();
  storeSubscription = null;
}
