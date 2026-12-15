package com.wallflow

import android.Manifest
import android.app.WallpaperManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Writes the wallpaper of one rule without the app being open.
 *
 * This is the single background engine: [WallflowService]'s 15 s tick drives it
 * ([SOURCE_TICK]), [RuleAlarmReceiver] drives it from an AlarmManager occurrence
 * (primary, inexact backstop or the one doze retry) and [ScreenOnReceiver] from
 * a screen-off / unlock broadcast. Every path ends in [applyRule] /
 * [applyRuleNow], so a timed rule and a "每次亮屏切换" rule rotate exactly the same
 * way, honour the same persisted cursor and apply the same framing the preview
 * showed.
 *
 * The `screen` / "每次亮屏切换" rule is applied on **ACTION_SCREEN_OFF**: the
 * wallpaper is written silently while the display is off, so the next unlock
 * shows the new image, and turning the screen off again rotates once more.
 * ACTION_SCREEN_ON is **not** a second trigger: it is a fast recovery path
 * ([SOURCE_SCREEN_ON_FASTPATH]). While an apply is still in flight it only
 * **joins** that apply (`joined-on-wake total=…ms`) and never starts a second
 * one; the in-flight apply is never aborted, so a fast lock / unlock cannot cut
 * a `setBitmap` short. Otherwise, only when nothing was written since that pulse
 * and the last write is older than [SCREEN_ON_RECOVERY_MS], it applies the missed
 * switch right away. Opening / resuming the app on a screen that is already on
 * never rotates anything.
 *
 * Invisible and reliable
 * ----------------------
 *  - A `setBitmap` of a 1080x2400 bitmap costs about a second on the target
 *    device, so the apply **starts at ACTION_SCREEN_OFF**, not at the wake. The
 *    receiver stamps `t0` and takes the `PARTIAL_WAKE_LOCK` on its own thread
 *    before the job is queued ([runScreenEvent]); the job then takes the
 *    pre-rendered bitmap of the plan from [screenBitmaps] and calls
 *    `WallpaperManager.setBitmap` without a decode. A cold cache is rendered
 *    synchronously with the sampled decode at the exact screen size
 *    ([decodeSampled], [sampleSizeFor]). The exact timeline is logged: `t0=`,
 *    `setBitmap-start … sinceOffMs=`, `setBitmap-ok … start/end`.
 *  - An ACTION_SCREEN_ON never aborts that write: it **joins** the in-flight
 *    apply (`joined-on-wake total=…ms`) and starts nothing of its own. One pulse
 *    therefore changes the wallpaper exactly once, while a lock → unlock → lock
 *    cycle is two pulses and rotates twice (each one is a new switch).
 *  - After a successful screen-off apply the **next** image is pre-decoded and
 *    pre-scaled into the cache in the background ([prefetchScreenBitmaps]), so
 *    the following screen-off is one cached `setBitmap` with zero decode. The
 *    cache keeps at most [SCREEN_CACHE_CAPACITY] bitmaps (the image just
 *    written plus the prefetched next one) and recycles every evicted bitmap.
 *  - Writing a wallpaper never needs the display to be on: the event lock is
 *    held from `t0` and every image attempt holds a second one across the cache
 *    lookup / decode / `setBitmap` ([writeOneImage]).
 *  - An apply whose image work exceeds [SLOW_APPLY_WARN_MS] logs a warning with
 *    the image id and the bitmap size, so a device that is too slow shows up in
 *    the self-check transcript instead of only in a missed switch.
 *  - A process that was killed around the pulse is caught up when an alarm or the
 *    service restarts it **while the display is still off** ([catchUpScreenOff]).
 *    The path is wired to the keeper's start only and refuses to run on an
 *    interactive display, so an Activity resume can never apply a switch.
 *  - A **duplicate** ACTION_SCREEN_OFF delivery ([SCREEN_OFF_RAPID_CYCLE_MS]) is
 *    collapsed at receipt, before any work is queued, and the persisted pulse
 *    time repeats that check across a process restart. An off → on → off cycle
 *    is *not* collapsed any more: a wake between the two pulses makes the second
 *    one a real switch, so a lock / unlock inside a second still changes the
 *    wallpaper.
 *
 * Idempotency per slot
 * --------------------
 * An occurrence is identified by a **slot key** derived from the rule's trigger:
 *
 *  - `interval` → the minute bucket of the occurrence (`interval:<minute>`),
 *  - `daily` / `weekday` → `clock:<yyyy-MM-dd>@<HH:mm>` (the rule's own clock
 *    time, so a deferred fire still belongs to its intended slot),
 *  - `sunrise` → `sun:<yyyy-MM-dd>@<sunrise|sunset>` (one slot per solar event
 *    per day; the wall-clock time moves, the event does not),
 *  - `screen` / `unlock` → `wake:<counter>` (the persisted wake counter
 *    [RuleScheduler.claimWakeSlot] advances once per pulse),
 *  - `battery` / `wifi` → `poll:<occurrence>` (unique per service-tick sample,
 *    so a duplicated tick cannot apply twice).
 *
 * `parallax` (光栅壁纸) has **no slot at all**: it is event driven (the app's
 * rule push, see [applyParallax]) and there is no clock occurrence to deduplicate.
 *
 * [RuleScheduler.readSlot] / [markSlotFired] persist the last slot that applied.
 * An attempt whose slot is already stored is skipped before any work, so the
 * service tick, the primary alarm and its 15 s backstop — which can all deliver
 * the same occurrence — rotate the wallpaper exactly once. A failed attempt does
 * not mark its slot, so the 15 s retry can still finish it.
 *
 * Determinism
 * -----------
 *  - The occurrence-level claim ([RuleScheduler.claimTrigger]) additionally makes
 *    the first delivery of one alarm occurrence win.
 *  - The interval gate is checked *before* the work: an `interval` fire earlier
 *    than its full interval is skipped, so a duplicated delivery or a stale alarm
 *    cannot re-apply (and cannot skip an image). The gate is per trigger kind:
 *    `daily` / `weekday` / `sunrise` use a short duplicate window, and
 *    `screen` / `unlock` / `battery` / `wifi` have no clock gate at all (their
 *    pulse / latch is the gate).
 *  - `lastFireAt`, the slot and the rotation cursor are written only after
 *    `setBitmap` succeeded. A failed image keeps them and records the error, and
 *    the **next image of the rule's ordered list** is tried before the attempt
 *    gives up ([MAX_IMAGE_ATTEMPTS]); only the image that actually applied moves
 *    the cursor.
 *  - The next occurrence is computed from **now** ([RuleScheduler.scheduleNext]),
 *    so a catch-up fire never replays a backlog of missed slots.
 *
 * Trigger conditions
 * ------------------
 * Nine triggers, and **every** one of them reports a human `下次可触发` string
 * ([sampleTrigger], `TriggerState.dueText`): `battery` → `低于 20% 时（当前 63%）`,
 * `wifi` → `连接「家」时（当前 家）`, `bluetooth` → `连接「AirPods」时`,
 * `sunrise` → `日出 06:42（明天）`, `daily` →
 * `每天 08:00`, `weekday` → `工作日 08:00`, `interval` → `每 240 分钟`, `screen` →
 * `下次熄屏时`, `unlock` → `下次解锁时`, `parallax` → `启用即生效（应用启动 / 壁纸
 * 变化时保持）`. Every attempt logs it as
 * `step=due nextDue="…"`, which is the line the diagnostics screen shows and the
 * wording the rule editor previews, so the two cannot drift.
 *
 *  - `parallax` (光栅壁纸) — **no clock and no weekday config**. Enabling the
 *    rule applies [ParallaxWallpaperService] immediately (the app's rule push is
 *    the event, [applyParallax]) and it stays applied: the app start / the next
 *    wallpaper or rule change re-asserts it. There is no still-image rotation
 *    and no system live-wallpaper picker — the engine is bound directly, and a
 *    refused bind leaves the current wallpaper untouched.
 *
 *  - `battery` — the service tick samples the level every 15 s
 *    ([RuleScheduler.runServiceTick]) and this runner **re-reads it at apply
 *    time**: "is the level below the threshold" is a *now* question, and the
 *    sample that delivered the occurrence can be older than the decode. The
 *    persisted latch holds the trigger until the level is back above
 *    `threshold + 5%` ([BATTERY_RESET_MARGIN]). A write that failed **releases**
 *    the latch ([releaseConditionLatch]), so the next 15 s sample retries the
 *    same crossing instead of the rule staying silent until the battery
 *    recovers — bounded to [MAX_CONDITION_RETRIES] attempts per episode and
 *    skipped for a rule with no images, so a broken rule cannot spin. There is
 *    deliberately no "charging" variant: the trigger is the level, never the
 *    power source.
 *  - `wifi` — the SSID is polled on every tick and re-read at apply time; the
 *    latch is the SSID of the connection that applied, so one connection fires
 *    once and a reconnect fires again. A read the platform refuses (no
 *    `ACCESS_FINE_LOCATION` on API 27+, a hidden SSID, no `WifiManager`) is
 *    logged with its exact reason **once per rule and reason**
 *    ([noteSsidFailureOnce]) instead of every 15 s, and the attempt is skipped.
 *  - `wifi` / `bluetooth` are also **event driven**: [WallflowService] registers
 *    a default-network callback, the Wi-Fi state / connectivity broadcasts and
 *    the Bluetooth ACL connected / disconnected broadcasts, and calls
 *    [evaluateWifiEvent] / [evaluateBluetoothEvent] on its connectivity thread.
 *    A matching rule is evaluated within a few hundred millis of the change
 *    instead of at the next 15 s tick; the tick stays as the safety net and both
 *    paths share the persisted latch (plus the per-slot gate below), so one
 *    connection applies exactly one wallpaper. Each event logs one summary:
 *    `event=wifi ssid=… applied=…` / `event=bluetooth name=… applied=…`.
 *    (Bluetooth has no clock occurrence: its rule is still persisted by the
 *    scheduler, which is why the attempt must never arm a next time for it.)
 *  - `sunrise` / `sunset` — the local solar time is computed by [RuleScheduler]
 *    from the stored coordinates. The runner keeps one daemon timer
 *    ([solarTimer]) that wakes just after local midnight, recomputes every
 *    sunrise rule through [RuleScheduler.scheduleNext] and logs both the
 *    previous and the new computed time ([runSolarMidnightRecompute]); every
 *    delivery additionally logs the event that fired and the next one it armed.
 *  - A condition that cannot be read at all is **not** a fire: a wallpaper is
 *    never chosen on a guess. The one-shot test alarm (the gate bypass) is the
 *    only delivery that runs a rule its condition would reject.
 *
 * Rotation persistence
 * --------------------
 * The rotation cursor, the shuffle bag and the id of the image that was applied
 * last are the native runner's own state ([RuleScheduler.peekIndex] /
 * [RuleScheduler.commitIndex]), keyed by rule id **and** screen and stored in
 * `wallflow_rotation`. JS never writes them and `syncRules` never resets them —
 * a force-stop (which drops the process, its alarms and the JS store's
 * in-memory state) or the cancel + re-add every app start performs must leave
 * the rotation where it was, so the next switch continues with the next image
 * instead of restarting at the first one. When the id list itself changed, the
 * cursor is mapped through the last applied id ([RuleScheduler.reconcileCursor]).
 *
 * The advance is always `next = (index + 1) % size` ([RuleScheduler.sequenceIndexAfter]):
 * a rule with N images cycles 1…N forever, and the last image is followed by the
 * first one also after a force-stop, because the persisted cursor is wrapped
 * rather than ended. A cursor that is not a valid index (the legacy `size`
 * "ended" marker, or a list that shrank) is re-based instead of failing the
 * write, and every planned step logs `cursor=n/size loop=advance|wrapped` — that
 * `loop=wrapped` line is the field regression check for "the sequence stops on
 * the last image". `src/store/ruleEngine.ts` (`advanceCursor`) mirrors the same
 * modulo so the UI preview and a foreground tick agree with the native runner.
 *
 * Memory and CPU
 * --------------
 *  - An image is decoded with `inSampleSize`: the bounds are read first, the
 *    largest sample size that still covers the display is computed and the
 *    decode is repeated with it ([decodeSampled], [sampleSizeFor]). A 2700x4800
 *    PNG is never allocated whole, so it cannot OOM the worker. Intermediate
 *    bitmaps are recycled.
 *  - The screen path keeps the last [SCREEN_CACHE_CAPACITY] finished, exactly
 *    screen-sized bitmaps in a small LRU ([ScreenBitmapCache], keyed by image id
 *    plus display size) — the hard memory bound of the path is **two**
 *    screen-sized bitmaps. A screen-off pulse **applies its image first** and
 *    only then pre-decodes and pre-scales the *next* image into that cache
 *    ([prefetchScreenBitmaps]), so the following switch needs no decode at all.
 *    An evicted bitmap is recycled.
 *  - Screen broadcasts run on their own single-thread executor, installed by
 *    [WallflowService] ([attachScreenExecutor]) or the lazy fallback when the
 *    process was started by a manifest broadcast without the keeper. A 15 s tick
 *    can therefore never queue its decode in front of a display pulse.
 *  - Every occurrence logs `step=apply-start` and, once it settled,
 *    `step=apply-done` with `decode=`, `setBitmap=` and `total=` millis plus
 *    `cache=hit|miss|none`, so the self-check screen shows real numbers. The
 *    individual stages keep their own `decodeMs=` / `frameMs=` / `setBitmapMs=`
 *    lines, and a screen apply also carries `t0=` (the ACTION_SCREEN_OFF receipt)
 *    and `sinceOffMs=` on the `setBitmap-start` / `setBitmap-ok` lines.
 *  - Every image attempt runs under a `PARTIAL_WAKE_LOCK` (30 s cap) acquired
 *    **before the cache lookup** and released in a `finally`, so a cached
 *    `setBitmap` and a cold decode are covered alike, and a dozing device
 *    finishes the write instead of losing the CPU halfway. A screen-off event
 *    additionally holds a second, shorter (8 s) lock that is acquired on the
 *    receiver's thread at `t0`, before the job is queued, so the pulse is
 *    handled within a few seconds even though it arrives just before the device
 *    suspends.
 *
 * Observability: every attempt produces one summary
 * `Log.i("WallflowRule", "rule=… trigger=… source=… result=… next=…")` line and
 * a `step=…` line for each stage of the pipeline (tick / alarm received, slot or
 * gate rejected / accepted, decode start / ok / failed, `setBitmap` ok / failed
 * with the reason), each carrying the image id and `attempt=n/N` so a skipped
 * image is explainable. Every occurrence additionally logs `step=apply-start` and
 * exactly one `step=apply-done` carrying `decode=`, `frame=`, `setBitmap=` and
 * `total=` millis plus `cache=hit|miss|none`, and the screen path logs
 * `step=prefetched` / `step=prefetch-failed` for the images it prepares ahead of
 * the next pulse. An empty persisted rule list is logged once with
 * `detail=no persisted rules` ([noteMissingRules]). Everything goes to logcat
 * and to a [LOG_CAPACITY] line ring buffer ([logLines] newest first,
 * [tailLines] newest last) that [WallpaperModule] exposes to JS via
 * `getRuleLog`.
 *
 * Work runs on background executors because decoding a photo (even sampled) and
 * handing it to the wallpaper service is far too slow for `onReceive`'s main
 * thread. [applyRule] enqueues on the shared rule worker; [runScreenEvent]
 * enqueues on the screen worker, so a tick and a display pulse never wait for
 * each other. The receivers' `goAsync()` keeps the process alive until the
 * callback runs.
 */
object RuleRunner {

    /** The log tag every background rule entry point shares. */
    const val TAG = "WallflowRule"

    /** Two deliveries of one screen pulse closer than this are the same pulse. */
    private const val MIN_SCREEN_GAP_MS = 2_000L

    /**
     * The window of a **duplicate** screen-off apply: one pulse delivered twice
     * (the manifest receiver plus the dynamic one, an OEM repeating the
     * broadcast) must not write the same image a second time.
     *
     * 250 ms, not the coarse 1.5 s "merge" it used to be: a user who locks and
     * unlocks inside a second gets a new wallpaper. A real off → on → off cycle
     * always rotates, however short it is, because a wake was seen between the
     * two pulses ([lastWakeSeenAt]); only a second pulse **without** a wake in
     * between is a duplicate, and even that only loses the redundant apply of
     * the image that is already on the wallpaper
     * ([duplicateImageAgeMs]) — the rotation itself still runs, so the cursor
     * advances and the next pulse applies the following image.
     *
     * The check runs at **receipt** ([runScreenEvent]), before any work is queued,
     * because a slow apply + prefetch of the first pulse can still be running
     * when the duplicate arrives, and a check evaluated only when the second job
     * finally starts would see a large gap and rotate a second time.
     *
     * The same value is the persisted backstop in [applyForScreenEvent] (for a
     * pulse delivered to a process that was restarted in between) and the window
     * of [duplicateImageAgeMs], so the three checks can never disagree.
     */
    private const val SCREEN_OFF_RAPID_CYCLE_MS = 250L

    /**
     * Mirror of `RuleScheduler.WAKE_DEBOUNCE_MS`: the persisted wake counter
     * ([RuleScheduler.claimWakeSlot]) does not advance inside this window, so two
     * screen-off pulses closer together than it share one `wake:<counter>` slot
     * key.
     *
     * A genuine lock → unlock → lock cycle inside the window therefore carries the
     * slot of the pulse before it, and without [applyRulePipeline]'s `rapidCycle`
     * flag the per-slot gate would mistake it for a duplicate delivery and change
     * nothing. That is why [runScreenEvent] marks *any* pulse with a wake since the
     * previous one as a rapid cycle, not only the ones inside
     * [SCREEN_OFF_RAPID_CYCLE_MS] (which is only the duplicate guard). The
     * scheduler's constant is private, so the value is repeated here next to the
     * only place on this side that depends on it.
     */
    private const val WAKE_SLOT_SHARED_MS = 2_000L

    private const val ASSET_PREFIX = "/android_asset/"

    /** One minute in millis: the `interval` slot bucket is one minute wide. */
    private const val MINUTE_MS = 60_000L

    /** Remembers when a screen event last wrote a wallpaper, across process death. */
    private const val EVENT_PREFS = "wallflow_screen_events"

    /**
     * Hysteresis of the `battery` trigger: once the level crossed below the
     * threshold and applied, the rule is re-armed only after the level climbs
     * back **above** `threshold + 5%`.
     *
     * Mirrors `BATTERY_RESET_MARGIN` in [RuleScheduler] and in
     * `src/store/ruleEngine.ts`, so the tick, the runner and the editor label all
     * describe the same latch.
     */
    private const val BATTERY_RESET_MARGIN = 5

    /**
     * The runner's own condition bookkeeping — the "log this SSID read failure
     * once" key of every rule — in a file of its own.
     *
     * The `battery` / `wifi` **latches** deliberately do *not* live here: they
     * live in the scheduler's store next to the rule payloads they belong to
     * (`wallflow_rules`), because the service tick sets them before it hands an
     * occurrence over and this runner clears them again when the write failed.
     * Sharing one latch is what makes that hand-over meaningful.
     */
    private const val CONDITION_PREFS = "wallflow_conditions"

    /** Last SSID read failure logged for one rule, so the same reason logs once. */
    private const val KEY_SSID_FAILURE = "ssidFailure"

    /** How far after local midnight the solar recompute runs. */
    private const val MIDNIGHT_GRACE_MS = 5_000L

    /**
     * How many times a failed write may release a polled trigger's latch before
     * the runner leaves it latched.
     *
     * Releasing the latch is what makes a `battery` crossing / a Wi-Fi
     * connection fire reliably, but a rule that can never write (a deleted
     * photo, a URI the provider stopped serving, no images at all) must not
     * re-decode every 15 s forever — and the battery sample runs exactly when
     * the battery is low. Three 15 s retries cover the transient failures this
     * is for; after that the rule waits for its next crossing / connection.
     */
    private const val MAX_CONDITION_RETRIES = 3

    /**
     * A retry episode ends after this long, so a later crossing of the same rule
     * starts a fresh budget instead of inheriting exhausted retries from an
     * earlier one.
     */
    private const val CONDITION_RETRY_EPISODE_MS = 10 * 60_000L

    /**
     * Wall-clock time of the last **accepted** ACTION_SCREEN_OFF pulse. It is not
     * the apply time: it is written before the decode starts, so it exists even
     * when the process is killed half-way through the write. Two uses:
     *
     *  - the persisted half of the [SCREEN_OFF_RAPID_CYCLE_MS] duplicate check (a
     *    second off pulse delivered to a restarted process is still one pulse),
     *  - the start of the current screen-off session, which is what the catch-up
     *    path ([catchUpScreenOff]) compares a rule's `lastFireAt` against.
     */
    private const val KEY_SCREEN_OFF_PULSE_AT = "screen_off_pulse_at"

    /**
     * Wall-clock time of the last ACTION_SCREEN_ON / ACTION_USER_PRESENT.
     *
     * This is what separates a **duplicate** off pulse from a real
     * lock → unlock → lock cycle across a process restart: a wake stamped after
     * the persisted pulse time means the display was back, so the next off pulse
     * is a new switch and must rotate ([applyForScreenEvent]).
     */
    private const val KEY_SCREEN_ON_AT = "screen_on_at"

    /** Start of the current off session; see [KEY_SCREEN_OFF_PULSE_AT]. */
    private const val KEY_SCREEN_OFF_SESSION_AT = "screen_off_session_at"

    /**
     * The off session the catch-up path already settled. One session applies at
     * most one switch: a service restart during the same off period (a clock
     * alarm, a task-removal restart, a sticky restart) must not rotate again.
     */
    private const val KEY_SCREEN_OFF_CATCHUP_SESSION = "screen_off_catchup_session"

    /**
     * Native parity with `INTERVAL_TOLERANCE` in `src/store/ruleEngine.ts`: an
     * `interval` rule fires only after its **full** interval has elapsed
     * (`now - lastFireAt >= interval`), never earlier. Kept as a factor so the
     * gate reads the same on both sides of the bridge.
     */
    private const val INTERVAL_TOLERANCE = 1.0

    /**
     * Duplicate window for `daily` / `weekday` rules. Their slot is already
     * enforced twice — [RuleScheduler.nextFireAt] places one alarm per day and
     * the per-slot gate skips a second delivery of the same `date@time` — so
     * gating them on their *native* 24 h interval would mean a deferred fire
     * (at 23:00 instead of 08:00) silently skips the next day. A short window
     * still stops the duplicate deliveries the gate is for.
     */
    private const val CLOCK_GATE_MS = 10 * 60_000L

    /**
     * Upper bound for the partial wake lock held around the whole apply step of
     * one rule (gate → decode → `setBitmap` → bookkeeping). A timeout (instead of
     * an explicit release only) means a crash mid-apply can never leave the CPU
     * pinned; each image attempt additionally takes [DECODE_WAKE_LOCK_TIMEOUT_MS]
     * in [writeOneImage], so a long fallback chain is still covered.
     */
    private const val WAKE_LOCK_TIMEOUT_MS = 30_000L

    private const val WAKE_LOCK_TAG = "wallflow:rule"

    /**
     * Upper bound for the CPU held around one whole screen-off event. The pulse
     * arrives just before the device may suspend and the broadcast must settle
     * well inside the platform's ~10 s `goAsync` budget, so the event holds the
     * CPU for at most this long; the per-image lock below still covers every
     * decode + `setBitmap` of each matching rule.
     */
    private const val SCREEN_OFF_WAKE_LOCK_MS = 8_000L

    /** Separate tag so "screen-off" is identifiable in a battery / lock audit. */
    private const val SCREEN_OFF_WAKE_LOCK_TAG = "wallflow:screen-off"

    /**
     * How old the last successful write must be before ACTION_SCREEN_ON applies
     * the missed switch.
     *
     * A screen-on that follows its screen-off inside this window is the same
     * pulse coming back: the write either already happened or is joining the
     * screen-off job. A longer gap means the screen-off apply never landed
     * (process killed, broadcast missed, wallpaper service refused it), and
     * without this path the user would keep looking at the old image until the
     * next cycle starts.
     */
    private const val SCREEN_ON_RECOVERY_MS = 30_000L

    /**
     * Finished, exactly screen-sized bitmaps the screen path keeps in memory
     * ([ScreenBitmapCache]): the image that was just written and the next image
     * of the rotation, which [prefetchScreenBitmaps] prepared for the following
     * screen-off. This is the hard memory bound of the screen path — at most two
     * bitmaps, never more; every evicted bitmap is recycled.
     */
    private const val SCREEN_CACHE_CAPACITY = 2

    /**
     * How many images of the rotation a screen-off pulse prepares **after** it
     * wrote its own: exactly the next image, so the next screen-off needs zero
     * decode. Together with the image that was just written this is
     * [SCREEN_CACHE_CAPACITY] bitmaps.
     */
    private const val SCREEN_PREFETCH_DEPTH = 1

    /**
     * Wallpaper work above this is logged as a warning with the image id and
     * bitmap size. The target device needs about a second for one 1080x2400
     * `setBitmap`, so a switch that takes more than two seconds is already
     * visible to the user and must not stay a silent miss.
     */
    private const val SLOW_APPLY_WARN_MS = 2_000L

    /**
     * How many images one occurrence may try before it gives up.
     *
     * One broken pick — an image the document provider no longer serves, a
     * thumbnail the codec rejects, a `setBitmap` the wallpaper service refuses —
     * must not eat the whole pulse, because the next pulse is a minute (or an
     * unlock) away. The next image of the ordered list is tried instead.
     */
    private const val MAX_IMAGE_ATTEMPTS = 3

    /**
     * Upper bound for the CPU held around **one image attempt**: decode, frame
     * and `setBitmap`. The lock is acquired before the decode and released in a
     * `finally` ([writeOneImage]) — a screen-off pulse arrives just before the
     * device may suspend, and losing the CPU half-way through the write is
     * exactly the intermittent failure this path must not produce.
     */
    private const val DECODE_WAKE_LOCK_TIMEOUT_MS = 30_000L

    /** Separate tag so the per-image lock is identifiable next to the rule one. */
    private const val DECODE_WAKE_LOCK_TAG = "wallflow:decode"

    /**
     * Ceiling for `inSampleSize`. The value is a power of two: [sampleSizeFor]
     * picks the largest one whose decoded image still covers the display.
     */
    private const val MAX_SAMPLE_SIZE = 32

    /** Refuse a remote debug image larger than this instead of buffering it. */
    private const val MAX_REMOTE_BYTES = 24 * 1024 * 1024

    /**
     * How many lines the ring buffer keeps. It holds the 15 s `step=tick`
     * decisions of [WallflowService] too, so it is larger than the attempt count.
     */
    private const val LOG_CAPACITY = 160

    /** Longest detail appended to one log line. */
    private const val DETAIL_MAX = 300

    /**
     * How much of the first persisted rule payload is dumped once as
     * `persisted=<json>` ([notePersistedOnce]).
     *
     * Large enough to contain the trigger and its neighbours, small enough that
     * a rotation with dozens of image ids cannot flood the [LOG_CAPACITY] ring.
     */
    private const val PERSISTED_DUMP_MAX = 800

    /**
     * The keys a persisted rule may carry its trigger kind under.
     *
     * `trigger` is what `src/native/rules.ts` pushes today; the others are the
     * aliases a payload written by another build / the editor's `type` field may
     * use. [triggerOf] reads all of them, so a shape change cannot make an
     * `unlock` rule invisible to its broadcast.
     */
    private val TRIGGER_KEYS = arrayOf("trigger", "triggerType", "triggerKind", "kind", "type")

    private const val RESULT_OK = "ok"
    private const val RESULT_FAILED = "failed"
    private const val RESULT_SKIPPED = "skipped"

    /** Sources: what asked for this attempt. Logged on every attempt line. */
    const val SOURCE_ALARM = "alarm"
    const val SOURCE_BACKSTOP = "backstop"
    const val SOURCE_RETRY = "retry"

    /**
     * The foreground service's 15 s tick ([RuleScheduler.runServiceTick]): the
     * stored next fire time is due and the service applies it. It carries that
     * stored occurrence in [RuleScheduler.EXTRA_TRIGGER_AT] as the alarm would,
     * so the per-slot gate and [RuleScheduler.claimTrigger] make a tick and an
     * alarm for the same occurrence apply one wallpaper, not two.
     */
    const val SOURCE_TICK = "tick"

    /**
     * A `screen` / "每次亮屏切换" rule applied from ACTION_SCREEN_OFF. The label is
     * what the self-check screen reads, so it proves the write came from the
     * display turning **off** (and not from an app start, a resume or a clock
     * occurrence).
     */
    const val SOURCE_SCREEN_OFF = "screen-off"

    /**
     * The ACTION_SCREEN_OFF switch recovered on a wake-up that happened **after**
     * the broadcast was lost: the process was killed while the display was off and
     * a later alarm / service restart brought it back ([catchUpScreenOff]).
     *
     * It is deliberately not [SOURCE_SCREEN_OFF]: the self-check screen must be
     * able to tell "the broadcast applied it" from "the restart caught it up",
     * while both count as a screen-off switch for the rotation and the cache. The
     * path is wired to [WallflowService]'s start only — an Activity resume can
     * never reach it, and the `isInteractive` gate rejects it even if it could.
     */
    const val SOURCE_SCREEN_OFF_CATCHUP = "screen-off-catchup"

    /** A `unlock` rule applied from ACTION_USER_PRESENT. */
    const val SOURCE_UNLOCK = "unlock"

    /**
     * A `parallax` (光栅壁纸) rule applied because the app pushed its rule set —
     * app start, a rule change or a wallpaper change ([WallpaperModule.syncRules],
     * which calls [applyParallax]).
     *
     * The trigger has **no clock and no weekday config**: this event is its whole
     * schedule. The apply binds [ParallaxWallpaperService] directly, so no system
     * live-wallpaper picker is ever opened; once bound the engine keeps running on
     * its own, and the next push re-asserts it (e.g. after the user set another
     * wallpaper in between).
     */
    const val SOURCE_PARALLAX_EVENT = "parallax-event"

    /**
     * A `wifi` rule applied from a **connectivity change** instead of the 15 s
     * service tick.
     *
     * [WallflowService] delivers it from the default-network callback and from
     * the `NETWORK_STATE_CHANGED_ACTION` / `CONNECTIVITY_ACTION` broadcasts, so a
     * connection is honoured within a few hundred millis instead of at the next
     * tick. The path still runs the whole [applyRulePipeline] (condition sample,
     * slot gate, latch), which is what keeps it from applying the same connection
     * twice: the event and the tick share the persisted Wi-Fi latch, and an
     * attempt whose slot already fired is skipped exactly like a tick's.
     */
    const val SOURCE_WIFI_EVENT = "wifi-event"

    /**
     * A `bluetooth` rule applied from `BluetoothDevice.ACTION_ACL_CONNECTED`.
     *
     * Bluetooth has no clock occurrence at all (the scheduler arms no reliable
     * next time for it), so this receiver path is its only trigger; the latch is
     * the device name / address of the connection that applied, cleared again by
     * `ACTION_ACL_DISCONNECTED`, so one connection applies once and a reconnect
     * applies again.
     */
    const val SOURCE_BLUETOOTH_EVENT = "bluetooth-event"

    /**
     * The ACTION_SCREEN_ON fast path.
     *
     * When a screen-off apply is still in flight when the display comes back, the
     * pulse only **joins** it (`joined-on-wake total=…ms`) and starts no second
     * apply. The in-flight write is never aborted. Otherwise, when nothing had
     * been written since that pulse and the last write was older than
     * [SCREEN_ON_RECOVERY_MS], it applies the missed switch. It is never a rule
     * trigger of its own, so merely opening / resuming the app does not rotate a
     * freshly applied wallpaper.
     */
    const val SOURCE_SCREEN_ON_FASTPATH = "screen-on-fastpath"

    /**
     * A screen broadcast the engine reacts to. The receiver delivers these; the
     * persisted rule names its trigger with [trigger] and [source] is the label
     * logged as `source=…` for the self-check screen.
     *
     * `screen` fires on **ACTION_SCREEN_OFF** only: the next wallpaper is
     * written silently while the display is off, so the user sees it on the next
     * unlock. `unlock` fires on ACTION_USER_PRESENT. ACTION_SCREEN_ON is mapped
     * only to the fast recovery path ([SOURCE_SCREEN_ON_FASTPATH]) — it never
     * rotates on its own, because firing it as a trigger would also rotate
     * whenever the app was merely opened or resumed.
     */
    enum class ScreenEvent(val action: String, val trigger: String, val source: String) {
        /** ACTION_SCREEN_OFF — the display went off; apply silently. */
        SCREEN_OFF(Intent.ACTION_SCREEN_OFF, "screen", RuleRunner.SOURCE_SCREEN_OFF),

        /**
         * ACTION_SCREEN_ON — the display came back. Not a trigger: while a
         * screen-off apply is still in flight it only joins it
         * (`joined-on-wake total=…ms`) and otherwise only recovers a switch that
         * never landed ([applyScreenOnFastpath]).
         */
        SCREEN_ON(Intent.ACTION_SCREEN_ON, "screen", RuleRunner.SOURCE_SCREEN_ON_FASTPATH),

        /** ACTION_USER_PRESENT — the user unlocked the device. */
        UNLOCK(Intent.ACTION_USER_PRESENT, "unlock", RuleRunner.SOURCE_UNLOCK);

        companion object {
            fun forAction(action: String?): ScreenEvent? {
                if (action.isNullOrEmpty()) return null
                return values().firstOrNull { it.action == action }
            }
        }
    }

    /**
     * One worker so two rules firing together cannot fight over the wallpaper,
     * and so the screen-event gap and the interval gate are checked and recorded
     * one at a time.
     */
    private val worker = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "wallflow-rule").apply { isDaemon = true }
    }

    /**
     * The executor the screen broadcasts run on, installed by [WallflowService]
     * through [attachScreenExecutor].
     *
     * It is deliberately **not** [worker]: a 15 s tick decoding a photo must not
     * queue in front of a display pulse, and a display pulse that is still
     * decoding must not make the next tick late. One thread keeps the screen
     * events themselves serialized, so the wake slot, the prefetched bitmap cache,
     * the rotation plan and the last-applied stamp are read in one order. The
     * prefetch of the following image runs on this same thread **after** the apply
     * of a pulse, never before it.
     */
    @Volatile
    private var screenExecutor: Executor? = null

    /**
     * The screen executor used when no keeper is attached: the process can be
     * started by the manifest SCREEN_OFF receiver alone, and a screen job that
     * outlives a service restart must still complete.
     */
    private val fallbackScreenExecutor: Executor by lazy {
        Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "wallflow-screen").apply { isDaemon = true }
        }
    }

    /** Screen-off jobs queued / running; an ACTION_SCREEN_ON joins these. */
    private val screenApplyInFlight = AtomicInteger(0)

    /**
     * The last [SCREEN_CACHE_CAPACITY] finished screen bitmaps, keyed by image id
     * plus exact display size ([ScreenBitmapCache]). Only the screen executor and
     * a screen-sourced apply touch it.
     */
    private val screenBitmaps = ScreenBitmapCache(SCREEN_CACHE_CAPACITY)

    /**
     * The rotation picks the screen path has already prepared, per rule id.
     *
     * The head is the pick the **next** screen-off apply has to use, so it hits
     * the bitmap [prefetchScreenBitmaps] decoded. The plan is what makes a
     * prefetch usable in `random` / `shuffle` mode as well, where a second
     * [RuleScheduler.peekIndex] would propose a different image. Kept in memory
     * only: the prefetched bitmaps die with the process, so a persisted plan
     * would buy nothing. [screenPlanLock] only covers the service-restart edge
     * where two screen executors briefly coexist.
     */
    private val screenPlans = HashMap<String, MutableList<RuleScheduler.RotationPick>>()
    private val screenPlanLock = Any()

    /**
     * Monotonic time of the last successful wallpaper write in this process, and
     * the image that was written. Read by the ACTION_SCREEN_ON recovery path to
     * tell a paired screen-on (nothing to do) from a missed screen-off apply.
     */
    @Volatile
    private var lastAppliedAt = 0L

    /** The image id of [lastAppliedAt]; null until the first write succeeded. */
    @Volatile
    private var lastAppliedId: String? = null

    /**
     * The rule [lastAppliedId] belongs to. The duplicate-image check
     * ([duplicateImageAgeMs]) only skips a write for the same rule: the same id
     * written by another rule can carry a different framing / target, and then it
     * is a real write, not a duplicate.
     */
    @Volatile
    private var lastAppliedRuleId: String? = null

    /**
     * Monotonic time of the last ACTION_SCREEN_OFF pulse, stamped on the
     * receiver's thread before the work is queued. A write newer than this is the
     * write of *this* pulse, so a following ACTION_SCREEN_ON must not rotate
     * again.
     */
    @Volatile
    private var lastScreenOffAt = 0L

    /**
     * Receipt time of the last **accepted** ACTION_SCREEN_OFF pulse, in
     * [SystemClock.elapsedRealtime] and in memory only.
     *
     * The duplicate check ([SCREEN_OFF_RAPID_CYCLE_MS]) compares against this at
     * receipt, never when a queued job starts: a second delivery of one pulse must
     * be recognised even while the first pulse is still applying and prefetching.
     * A rejected pulse leaves it untouched, so a real pulse after the duplicate is
     * still compared with the last accepted one.
     */
    @Volatile
    private var lastScreenOffPulseAt = 0L

    /**
     * Receipt time of the last ACTION_SCREEN_ON / ACTION_USER_PRESENT, in
     * [SystemClock.elapsedRealtime].
     *
     * This is what separates a duplicate off pulse from a real off → on → off
     * cycle: a wake newer than the previous off pulse means the display was back,
     * so the pulse is a new switch and rotates even inside
     * [SCREEN_OFF_RAPID_CYCLE_MS]. Without it a fast lock / unlock would look
     * exactly like a broadcast delivered twice and the user would get no change.
     */
    @Volatile
    private var lastWakeSeenAt = 0L

    /**
     * Increments once per accepted ACTION_SCREEN_OFF pulse.
     *
     * The prefetch of the previous pulse checks it between images
     * ([prefetchScreenBitmaps]): a new pulse must never wait behind a stale
     * pre-decode of the next image, because that is exactly the delay that makes
     * the following switch visible.
     */
    private val screenOffPulseSeq = AtomicLong(0L)

    /**
     * Total millis of the last settled ACTION_SCREEN_OFF apply, from its `t0`
     * receipt to the end of the rule loop, and the image it wrote.
     *
     * The ACTION_SCREEN_ON job runs on the same single screen thread, so by the
     * time it is scheduled the in-flight apply it joined has settled and these
     * are its numbers: the `joined-on-wake total=…ms` line reports the real
     * duration of the write that a fast wake did **not** cancel. `-1` / null
     * until the first screen-off apply.
     */
    @Volatile
    private var lastScreenOffApplyTotalMs = -1L

    @Volatile
    private var lastScreenOffApplyImage: String? = null

    /** Folds the duplicate ACTION_SCREEN_ON deliveries of one wake pulse. */
    @Volatile
    private var lastScreenOnFastpathAt = 0L

    /**
     * Install the service-owned screen executor. Idempotent: a restarted service
     * replaces the previous executor, and the fallback stays for a job that was
     * already running on the old one.
     */
    fun attachScreenExecutor(executor: Executor) {
        screenExecutor = executor
    }

    /**
     * Drop [executor] again when its owner goes away. Only the executor that is
     * currently installed is cleared, so a late `onDestroy` of an old service
     * cannot unhook the replacement.
     */
    fun detachScreenExecutor(executor: Executor) {
        if (screenExecutor === executor) screenExecutor = null
    }

    /**
     * The outcome of one attempt, kept for the caller (the screen-event loop
     * counts successes) and for the log line.
     */
    data class Attempt(
        val ruleId: String,
        val trigger: String,
        val source: String,
        val result: String,
        val nextFireAt: Long,
        val wallpaperId: String? = null,
        val error: String? = null
    ) {
        val ok: Boolean get() = result == "ok"
    }

    // -------------------------------------------------------------- ring buffer

    /**
     * The engine's log lines, oldest first, newest last; guarded by [logLock]. A
     * plain [ArrayList] ring (not `java.util.ArrayDeque`, whose android.jar stub
     * lacks the deque helpers) so the buffer stays trivial and portable.
     */
    private val logRing = ArrayList<String>(LOG_CAPACITY)
    private val logLock = Any()

    /**
     * True once [noteMissingRules] explained an empty rule set. Written once per
     * "no rules" episode: the flag is cleared again as soon as a persisted rule
     * is visible, so a second force-stop is explained a second time while a
     * stream of pulses cannot push the explanation out of the ring buffer.
     */
    private val noPersistedRulesLogged = AtomicBoolean(false)

    /**
     * True once the first persisted rule payload of this process was dumped as
     * `persisted=<json>` ([notePersistedOnce]). The unlock-trigger regression is
     * usually a payload shape mismatch, and one dump per process is enough to
     * expose it without flooding the [LOG_CAPACITY] ring on every pulse.
     */
    private val persistedRuleDumped = AtomicBoolean(false)

    /**
     * The last [limit] lines, **newest first** — the logcat-style view.
     *
     * [tailLines] is the transcript order `WallpaperModule.getRuleLog` returns.
     * The ring is deliberately in-process only, because it is a debugging status
     * surface, not a durable audit log.
     */
    fun logLines(limit: Int = LOG_CAPACITY): List<String> = synchronized(logLock) {
        logRing.asReversed().take(limit.coerceIn(0, LOG_CAPACITY))
    }

    /**
     * The last [limit] lines **newest last**, i.e. in the order they happened.
     *
     * This is what `WallpaperModule.getRuleLog` hands to JS: a tail reads like a
     * transcript (the last line is the most recent step), which is what makes
     * "where did the pipeline stop" answerable by looking at the bottom.
     */
    fun tailLines(limit: Int = LOG_CAPACITY): List<String> = synchronized(logLock) {
        val take = limit.coerceIn(0, logRing.size)
        if (take == 0) emptyList() else logRing.subList(logRing.size - take, logRing.size).toList()
    }

    /**
     * Append one line to the same ring/log for callers that are not an attempt
     * themselves (the receivers' timeout line). Never throws.
     */
    fun record(line: String) {
        try {
            note(line)
        } catch (error: Throwable) {
            Log.e(TAG, "could not record a rule status line", error)
        }
    }

    // ------------------------------------------------------------------ alarms

    /**
     * The single entry point: apply [ruleId] because [source] asked for it.
     *
     * [source] is one of [SOURCE_TICK], [SOURCE_ALARM], [SOURCE_BACKSTOP],
     * [SOURCE_RETRY], [SOURCE_SCREEN_OFF] / [SOURCE_UNLOCK] (the [ScreenEvent]
     * source labels) or any other label a caller wants in the log. [occurrence]
     * is the event's occurrence: the alarm's `EXTRA_TRIGGER_AT`, the due fire
     * time the service tick found, or the wake counter of a screen event. It
     * selects the slot key and is what deduplicates the tick, the primary and
     * the backstop deliveries of the same occurrence.
     *
     * The attempt runs on the rule worker. [onFinished] runs exactly once, on
     * that worker, after the attempt settled — it is the receivers'
     * `PendingResult.finish()` hook.
     */
    fun applyRule(
        context: Context,
        ruleId: String,
        source: String,
        occurrence: Long = 0L,
        onFinished: () -> Unit = {}
    ) {
        val appContext = context.applicationContext
        val job = Runnable {
            try {
                applyRuleNow(appContext, ruleId, source, occurrence)
            } catch (error: Throwable) {
                // applyRuleNow handles its own failures; this is the last net so
                // a receiver's PendingResult is always finished.
                Log.e(TAG, "rule $ruleId failed on $source", error)
            } finally {
                safeFinish(onFinished)
            }
        }

        if (!submit(job)) safeFinish(onFinished)
    }

    /**
     * Apply one rule and report the measured work of the occurrence.
     *
     * This is the thin timing shell around [applyRulePipeline]: it logs
     * `step=apply-start` before anything else and `step=apply-done` once the
     * attempt settled, whatever its result. The `apply-done` line carries the
     * real numbers the self-check screen needs — `decode=`, `setBitmap=` and
     * `total=` millis — plus `frame=` and `cache=hit|miss|none`, which is what
     * tells a warm (prefetched) switch from a cold one. A cached switch is a
     * single `setBitmap`, so its `total` is the actual "the user has not looked
     * yet" latency. `duplicate=image` marks the one attempt that wrote nothing
     * because the image was already on the wallpaper ([duplicateImageAgeMs]).
     */
    private fun applyRuleNow(
        context: Context,
        ruleId: String,
        source: String,
        occurrence: Long,
        plannedPick: RuleScheduler.RotationPick? = null,
        screenOffAt: Long = 0L,
        rapidCycle: Boolean = false
    ): Attempt {
        val startedAt = SystemClock.elapsedRealtime()
        val timing = ApplyTiming().apply { this.screenOffAt = screenOffAt }
        note(
            "rule=${ruleId.ifEmpty { "unknown" }} source=$source occurrence=$occurrence " +
                "step=apply-start" + (if (screenOffAt > 0L) " t0=$screenOffAt" else "")
        )
        val attempt =
            applyRulePipeline(context, ruleId, source, occurrence, plannedPick, timing, rapidCycle)
        val finishedAt = SystemClock.elapsedRealtime()
        note(
            "rule=${attempt.ruleId.ifEmpty { "unknown" }} " +
                "trigger=${attempt.trigger.ifEmpty { "unknown" }} source=$source " +
                "result=${attempt.result} step=apply-done decode=${timing.decodeMs}ms " +
                "frame=${timing.frameMs}ms setBitmap=${timing.setBitmapMs}ms " +
                "total=${finishedAt - startedAt}ms " +
                "cache=${if (!timing.wrote) "none" else if (timing.cacheHit) "hit" else "miss"}" +
                (if (timing.duplicateImage) " duplicate=image" else "") +
                (if (timing.screenOffAt > 0L) {
                    " t0=${timing.screenOffAt} sinceOffMs=${finishedAt - timing.screenOffAt}"
                } else {
                    ""
                })
        )
        return attempt
    }

    /**
     * The body of [applyRuleNow]: gate → apply → bookkeeping → arm the next alarm.
     *
     * [plannedPick] is the screen plan's rotation proposal ([screenPickFor]): the
     * write starts at that image instead of planning a second one, so the
     * prefetched bitmap is the one `setBitmap` receives even in `random` mode.
     * Every other caller passes null and the pick is planned here.
     *
     * [timing] receives the decode / frame / `setBitmap` millis of the write, so
     * [applyRuleNow] can log them with the occurrence.
     *
     * [rapidCycle] marks a real lock → unlock → lock cycle: a wake happened
     * between this screen-off pulse and the previous one, so the pulse is a new
     * switch and not a duplicate delivery. When it is short enough to share the
     * previous pulse's wake slot ([WAKE_SLOT_SHARED_MS], the scheduler only
     * advances its counter outside that debounce) the per-slot gate has to let it
     * through instead of treating it as a duplicate.
     *
     * Returns the attempt instead of throwing; every branch logs exactly one
     * line through [report] and stores the failure text through
     * [RuleScheduler.recordError].
     */
    private fun applyRulePipeline(
        context: Context,
        ruleId: String,
        source: String,
        occurrence: Long,
        plannedPick: RuleScheduler.RotationPick?,
        timing: ApplyTiming,
        rapidCycle: Boolean = false
    ): Attempt {
        // First pipeline step: say that something reached the engine at all.
        // Without this line "the rule never fired" is indistinguishable from
        // "the alarm never arrived".
        val receivedStep = when {
            source == SOURCE_TICK -> "tick-received"
            isAlarmSource(source) -> "alarm-received"
            else -> "event-received"
        }
        note(
            "rule=${ruleId.ifEmpty { "unknown" }} source=$source " +
                "occurrence=$occurrence step=$receivedStep"
        )

        val config = RuleScheduler.readConfig(context, ruleId)
        if (config == null) {
            RuleScheduler.cancel(context, ruleId)
            return report(
                Attempt(ruleId, "", source, RESULT_SKIPPED, 0L, error = "no persisted config"),
                "no-config"
            )
        }
        // Read the trigger kind through the tolerant resolver: a payload that
        // keeps it under another key (or as an ACTION_USER_PRESENT /
        // ACTION_SCREEN_OFF name) would otherwise fall back to "interval" and
        // never be applied by its broadcast.
        val trigger = triggerOf(config) ?: "interval"

        // A 光栅 / `parallax` rule is the one trigger with **no schedule and no
        // image rotation**: it applies the live wallpaper engine itself. It has
        // no clock, no weekday set and no slot, so none of the gates below apply;
        // a legacy alarm that still delivers one simply re-asserts the bind.
        // (`applyRuleNow` already logs apply-start / apply-done around this.)
        if (trigger == "parallax") {
            return applyParallaxConfig(context, ruleId, config, source)
        }

        // Sample the trigger once, before the gates: every kind reports a human
        // `下次可触发` string here, and the two device triggers are re-read now
        // instead of trusting the 15 s sample that delivered the occurrence.
        // [`sampleTrigger`] also arms the midnight solar recompute of a sunrise
        // rule, so the plan stays fresh even when no delivery is due. The short
        // `nextLabel=` form is kept for `nextDueLabel()` parity in
        // src/store/ruleEngine.ts.
        val state = sampleTrigger(context, ruleId, config, trigger, System.currentTimeMillis())
        note(
            "rule=$ruleId trigger=$trigger step=due nextDue=\"${state.dueText}\" " +
                "nextLabel=\"${state.shortLabel}\""
        )

        try {
            // The one-shot test bypass (WallpaperModule.scheduleTestAlarm) is
            // decided before every gate: a test is the one delivery allowed to
            // run a rule its own trigger would reject — including an
            // event-driven rule, whose clock delivery is stale by definition.
            // Consuming it here means exactly one delivery is bypassed.
            val bypass = consumesTestBypass(source) &&
                RuleScheduler.consumeGateBypass(context, ruleId)

            // A clock delivery that reaches a broadcast-driven rule is stale:
            // screen / unlock rules belong to [ScreenOnReceiver], so do not
            // rotate and do not cancel the rule. A leftover alarm for a polled
            // rule (`battery` / `wifi`) is stale as well: only the service tick
            // decides those, and only its retry may finish a failed write.
            // A test alarm is the exception: it is a deliberate one-shot for any
            // trigger kind, so its bypass carries it past this stale check.
            val staleAlarm = !bypass &&
                ((isBroadcastTrigger(trigger) && isClockSource(source)) ||
                    (isPolledTrigger(trigger) &&
                        (source == SOURCE_ALARM || source == SOURCE_BACKSTOP)))
            if (staleAlarm) {
                return report(
                    Attempt(
                        ruleId,
                        trigger,
                        source,
                        RESULT_SKIPPED,
                        0L,
                        error = "event driven rule"
                    ),
                    "stale clock occurrence=$occurrence"
                )
            }

            // `weekday` is "daily, but only on the selected weekdays": a stale
            // alarm that arrives on another day must not rotate. The occurrence
            // (not `now`) names the day the alarm was armed for. A test alarm is
            // not tied to a weekday at all, so its bypass skips the day gate too.
            val dayReference = if (occurrence > 0L) occurrence else System.currentTimeMillis()
            if (!bypass && !isDayAllowed(config, dayReference)) {
                val next = RuleScheduler.ensureNext(context, ruleId)
                return report(
                    Attempt(
                        ruleId,
                        trigger,
                        source,
                        RESULT_SKIPPED,
                        next,
                        error = "weekday not selected"
                    ),
                    "day-not-selected day=${SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date(dayReference))}"
                )
            }

            // The trigger's own condition, re-read by [sampleTrigger] above: a
            // `battery` threshold and a Wi-Fi connection are *now* questions, and
            // the sample that delivered this occurrence can already be older than
            // the apply. A condition that no longer holds — the phone was plugged
            // in, the device rejoined another network — must not rotate a
            // wallpaper, and a state the platform will not report is skipped too,
            // because a wallpaper is never chosen on a guess. A test alarm
            // (`bypass`) is the one deliberate exception.
            val condition = state.condition
            if (condition != null) {
                note(
                    "rule=$ruleId trigger=$trigger step=condition met=${condition.met} " +
                        "detail=${condition.detail}"
                )
                if (!bypass && condition.met != true) {
                    val next = RuleScheduler.ensureNext(context, ruleId)
                    return report(
                        Attempt(
                            ruleId,
                            trigger,
                            source,
                            RESULT_SKIPPED,
                            next,
                            error = if (condition.met == null) {
                                "condition unreadable"
                            } else {
                                "condition not met"
                            }
                        ),
                        "met=${condition.met} detail=${condition.detail}"
                    )
                }
            }

            // The per-slot idempotency gate: an occurrence has exactly one slot
            // key and a slot that already applied is skipped before any work.
            // This is what makes the 15 s service tick, the primary alarm and
            // its backstop deliver one wallpaper instead of three.
            //
            // A real lock → unlock → lock cycle is the one exception: the wake
            // slot of a screen pulse is handed out by a 2 s debounce, so a genuine
            // second cycle carries the slot of the first one. Skipping it is
            // exactly the "I locked and unlocked and nothing changed" failure, so
            // [rapidCycle] rotates anyway and re-marks the same slot below.
            val now = System.currentTimeMillis()
            val slot = slotKeyFor(config, trigger, occurrence, now)
            val slotFired = slot.isNotEmpty() && slot == RuleScheduler.readSlot(context, ruleId)
            if (rapidCycle && slotFired) {
                note("rule=$ruleId step=slot-rapid-cycle slot=$slot detail=rotate-anyway")
            }
            if (!bypass && !rapidCycle && slotFired) {
                val next = RuleScheduler.ensureNext(context, ruleId)
                note("rule=$ruleId step=slot-skip slot=$slot")
                return report(
                    Attempt(
                        ruleId,
                        trigger,
                        source,
                        RESULT_SKIPPED,
                        next,
                        error = "slot already fired"
                    ),
                    "slot=$slot"
                )
            }

            // One occurrence is delivered by up to four paths: the service tick,
            // the primary alarm, a 15 s backstop carrying the same trigger time
            // and maybe a retry. Only the first may do the work; the others must
            // not skip an image. A test occurrence is not a real one, so its
            // bypass keeps it from claiming the time: a real occurrence must
            // never be deduplicated against a timestamp a test wrote.
            if (!bypass && isClaimedSource(source) && occurrence > 0L) {
                if (!RuleScheduler.claimTrigger(context, ruleId, occurrence)) {
                    val next = RuleScheduler.ensureNext(context, ruleId)
                    return report(
                        Attempt(
                            ruleId,
                            trigger,
                            source,
                            RESULT_SKIPPED,
                            next,
                            error = "occurrence already applied"
                        ),
                        "duplicate occurrence=$occurrence"
                    )
                }
            }

            // A retry exists only to finish an occurrence that did not apply: if
            // the original attempt actually succeeded, the retry is a stale one.
            if (source == SOURCE_RETRY && occurrence > 0L) {
                val lastFire = RuleScheduler.readLastFireAt(context, ruleId)
                if (lastFire >= occurrence) {
                    val next = RuleScheduler.ensureNext(context, ruleId)
                    return report(
                        Attempt(
                            ruleId,
                            trigger,
                            source,
                            RESULT_SKIPPED,
                            next,
                            error = "occurrence already applied"
                        ),
                        "duplicate retry lastFire=$lastFire"
                    )
                }
            }

            // The interval gate, checked before any work: the rule's full gate
            // (its own interval for `interval`, [CLOCK_GATE_MS] for the clock
            // kinds, 0 for broadcast / polled) must have elapsed since the last
            // *successful* apply.
            val interval = RuleScheduler.readIntervalMs(context, ruleId)
            val lastFire = RuleScheduler.readLastFireAt(context, ruleId)
            val gate = gateFor(config, interval)
            val elapsed = if (lastFire > 0L) "${now - lastFire}ms" else "never"
            if (!bypass && gate > 0L && lastFire > 0L && now - lastFire < gate) {
                note("rule=$ruleId step=gate-rejected elapsed=$elapsed gate=${gate}ms")
                // Not applied, so the cursor, lastFireAt and the slot stay
                // untouched; the chain is kept so the real occurrence still fires.
                val next = RuleScheduler.ensureNext(context, ruleId)
                return report(
                    Attempt(
                        ruleId,
                        trigger,
                        source,
                        RESULT_SKIPPED,
                        next,
                        error = "interval gate"
                    ),
                    "gated elapsed=${now - lastFire}ms gate=${gate}ms"
                )
            }
            note(
                "rule=$ruleId step=gate-accepted elapsed=$elapsed gate=${gate}ms " +
                    "bypass=$bypass slot=$slot"
            )

            // Hold the CPU through decode + setBitmap: a dozing device must
            // finish the write it started, not lose it halfway.
            val wakeLock = acquireWakeLock(context)
            try {
                val write = writeNextWallpaper(
                    context,
                    ruleId,
                    config,
                    timing,
                    plannedPick = plannedPick,
                    preferCached = isScreenSource(source)
                )

                if (!write.ok) {
                    val error = write.error ?: "wallpaper write failed"
                    // Failure: lastFireAt, the slot and the cursor deliberately
                    // stay put, so nothing is skipped. The write already tried the
                    // next images of the ordered list (up to MAX_IMAGE_ATTEMPTS);
                    // the failure text is kept next to the rule for the status
                    // surface.
                    RuleScheduler.recordError(context, ruleId, error)
                    // Reliability of the polled triggers: their latch is set by
                    // the tick *before* the apply, which is what keeps a slow
                    // wallpaper write from being decided twice — but it also
                    // means a failed write would swallow the crossing and the
                    // rule would stay silent until the battery climbed 5 % above
                    // the threshold / the phone rejoined the network. Release it
                    // so the next 15 s sample retries the same condition.
                    releaseConditionLatch(context, ruleId, trigger, config, error)
                    val next = safeScheduleNext(context, ruleId, trigger)
                    var detail = error
                    if (canRetry(source) && isDeviceAsleep(context)) {
                        if (RuleScheduler.armRetry(context, ruleId, occurrence)) {
                            detail += " retryIn=${RuleScheduler.RETRY_DELAY_MS}ms"
                        }
                    }
                    return report(
                        Attempt(ruleId, trigger, source, RESULT_FAILED, next, error = error),
                        detail
                    )
                }

                // Success: this is the only place the slot, lastFireAt and the
                // cursor move, in this order, before the next occurrence is armed.
                // The committed id is the image that really reached the wallpaper
                // service, so a later id-list change (reorder / removal) can
                // continue after *that* image.
                val finishedAt = System.currentTimeMillis()
                RuleScheduler.markSlotFired(context, ruleId, slot)
                RuleScheduler.markFired(context, ruleId, finishedAt)
                write.pick?.let { pick ->
                    RuleScheduler.commitIndex(
                        context = context,
                        ruleId = ruleId,
                        pick = pick,
                        screen = RuleScheduler.screenScope(config),
                        appliedId = write.wallpaperId,
                        size = write.size
                    )
                }
                RuleScheduler.clearError(context, ruleId)
                // A write landed: any retry budget of this rule is spent.
                clearConditionRetries(context, ruleId)
                // The screen-on recovery compares this stamp with the pulse it
                // follows: a write newer than lastScreenOffAt already covers that
                // pulse, so the screen coming back on must not rotate again.
                lastAppliedAt = SystemClock.elapsedRealtime()
                lastAppliedId = write.wallpaperId
                lastAppliedRuleId = ruleId

                // A background apply is invisible to a running UI: JS only knows
                // about writes it started itself. Push the result to the store as
                // a device event so the home card / next preview follow the real
                // wallpaper while the app is open. [emitApplied] never throws, so
                // a process without a bridge (the normal background case) simply
                // logs `notifiedJs=false` and the attempt still succeeds.
                write.wallpaperId?.let { appliedImage ->
                    val appliedTarget = wallpaperTargetName(config.optString("target", "both"))
                    val notified = WallpaperModule.emitApplied(
                        ruleId = ruleId,
                        imageId = appliedImage,
                        target = appliedTarget,
                        at = finishedAt
                    )
                    note(
                        "rule=$ruleId step=wallpaper-applied image=$appliedImage " +
                            "target=$appliedTarget at=$finishedAt notifiedJs=$notified"
                    )
                }

                val next = safeScheduleNext(context, ruleId, trigger)
                if (trigger == "sunrise") {
                    // The write re-armed the solar occurrence from *now*: log the
                    // event that fired and the computed time of the next one, so
                    // the transcript shows real sunrise / sunset clock times and
                    // not only an alarm epoch.
                    note(
                        "rule=$ruleId trigger=sunrise step=solar-rescheduled " +
                            "event=${sunEventOf(config)} " +
                            "fired=${fireTimeText(occurrence)} next=${fireTimeText(next)} " +
                            "crossedMidnight=${dayIndex(occurrence) != dayIndex(finishedAt)}"
                    )
                }
                return report(
                    Attempt(
                        ruleId,
                        trigger,
                        source,
                        RESULT_OK,
                        next,
                        wallpaperId = write.wallpaperId,
                        error = null
                    ),
                    "applied=${write.wallpaperId} target=${config.optString("target", "both")} slot=$slot"
                )
            } finally {
                releaseWakeLock(wakeLock)
            }
        } catch (error: Throwable) {
            // Unexpected (bitmap OOM, provider crash, …): still record why, still
            // keep the chain alive, and never let the receiver see a throw.
            val message = describe(error)
            runCatching { RuleScheduler.recordError(context, ruleId, message) }
            val next = safeScheduleNext(context, ruleId, trigger)
            return report(
                Attempt(ruleId, trigger, source, RESULT_FAILED, next, error = message),
                message,
                error
            )
        }
    }

    // ------------------------------------------------- parallax (光栅壁纸)

    /**
     * Apply one event-driven `parallax` (光栅) rule.
     *
     * This is the trigger's **whole schedule**: it is called by
     * [WallpaperModule.syncRules] on app start and on every rule / wallpaper
     * change. There is no occurrence, no slot, no interval gate and no rotation —
     * a parallax rule does not select a still image at all, it selects
     * [ParallaxWallpaperService], and the engine then keeps running on its own.
     *
     * [payloadJson] is the rule entry exactly as the push carried it, so the
     * apply never has to race the scheduler store `syncRules` prunes right
     * after. When it is null the persisted payload is read instead.
     *
     * The engine is bound **directly** ([ParallaxWallpaperService.selectDirectly]):
     * the system live-wallpaper picker is never opened, so an apply can never
     * navigate the user away. When the OS refuses the bind, the wallpaper that is
     * already set stays in place and the attempt reports `result=failed` with the
     * reason in the rule log.
     *
     * Runs on the shared rule worker; [onFinished] fires once after the attempt.
     */
    fun applyParallax(
        context: Context,
        ruleId: String,
        payloadJson: String? = null,
        source: String = SOURCE_PARALLAX_EVENT,
        onFinished: () -> Unit = {}
    ) {
        val appContext = context.applicationContext
        val job = Runnable {
            try {
                applyParallaxNow(appContext, ruleId, payloadJson, source)
            } catch (error: Throwable) {
                // The attempt reports itself; this is only the last net so a
                // caller's callback is always released.
                Log.e(TAG, "parallax rule $ruleId failed on $source", error)
            } finally {
                safeFinish(onFinished)
            }
        }
        if (!submit(job)) safeFinish(onFinished)
    }

    /** Resolve the payload, then apply the parallax rule (worker thread). */
    private fun applyParallaxNow(
        context: Context,
        ruleId: String,
        payloadJson: String?,
        source: String
    ): Attempt {
        val config = payloadJson
            ?.let { raw -> if (raw.isBlank()) null else runCatching { JSONObject(raw) }.getOrNull() }
            ?: RuleScheduler.readConfig(context, ruleId)
        if (config == null) {
            return report(
                Attempt(
                    ruleId,
                    "parallax",
                    source,
                    RESULT_SKIPPED,
                    0L,
                    error = "no rule payload"
                ),
                "no-config"
            )
        }
        return applyParallaxConfig(context, ruleId, config, source)
    }

    /**
     * Bind [ParallaxWallpaperService] for one `parallax` rule.
     *
     * Never throws and never opens a system panel: the only failure mode is a
     * refused bind, which leaves the current wallpaper untouched. No next time is
     * armed — a parallax rule has no clock occurrence — and nothing is written to
     * the rotation state, because there is no image rotation to advance.
     */
    private fun applyParallaxConfig(
        context: Context,
        ruleId: String,
        config: JSONObject,
        source: String
    ): Attempt {
        val trigger = triggerOf(config) ?: "parallax"
        if (trigger != "parallax") {
            return report(
                Attempt(ruleId, trigger, source, RESULT_SKIPPED, 0L, error = "not a parallax rule"),
                "trigger=$trigger"
            )
        }
        val result = bindParallax(context, ruleId, config)
        note(
            "rule=$ruleId trigger=parallax source=$source " +
                "step=parallax-${if (result.ok) "applied" else "failed"} ${result.detail}"
        )
        return report(
            Attempt(
                ruleId,
                "parallax",
                source,
                if (result.ok) RESULT_OK else RESULT_FAILED,
                0L,
                error = result.error
            ),
            result.detail
        )
    }

    /** One parallax bind attempt: `ok`, a log detail and the failure text. */
    private class ParallaxBind(
        val ok: Boolean,
        val detail: String,
        val error: String? = null
    )

    /**
     * Bind the 光栅 engine for the surfaces the rule chose.
     *
     * Android binds a `WallpaperService` to the **whole** wallpaper, so one direct
     * `WallpaperManager.setWallpaperComponent` is what applies the engine; the
     * rule's `target` (`lock+home` or `only home`) decides what the caller asked
     * for and is logged with the attempt. The engine then paints both surfaces,
     * which is the only thing a live wallpaper can do — the lock/home split the
     * still writer supports does not exist for a live wallpaper.
     *
     * Nothing here navigates anywhere; a refused / failed bind is just a
     * `result=failed` log line, and the previously set wallpaper stays.
     */
    private fun bindParallax(context: Context, ruleId: String, config: JSONObject): ParallaxBind {
        val target = config.optString("target", "both").ifEmpty { "both" }
        val surfaces = if (target == "home") "home+lock(live-wallpaper)" else "lock+home"
        if (ParallaxWallpaperService.layerPaths(context).isEmpty()) {
            return ParallaxBind(
                ok = false,
                detail = "target=$target surfaces=$surfaces detail=no-stored-photos",
                error = "no parallax photos stored"
            )
        }
        if (ParallaxWallpaperService.isSelected(context)) {
            note(
                "rule=$ruleId trigger=parallax step=parallax-already-applied " +
                    "target=$target surfaces=$surfaces"
            )
            return ParallaxBind(true, "target=$target surfaces=$surfaces detail=already-applied")
        }
        return if (ParallaxWallpaperService.selectDirectly(context)) {
            ParallaxBind(
                ok = true,
                detail = "target=$target surfaces=$surfaces method=set-wallpaper-component"
            )
        } else {
            ParallaxBind(
                ok = false,
                detail = "target=$target surfaces=$surfaces detail=bind-refused " +
                    "keeping-current-wallpaper",
                error = "the OS refused the live-wallpaper bind"
            )
        }
    }

    // ---------------------------------------------------- connectivity events

    /**
     * Evaluate every active `wifi` rule because the **connection changed**, right
     * now, instead of waiting for the next 15 s service tick.
     *
     * Called by [WallflowService]'s connectivity thread from
     * `ConnectivityManager.registerDefaultNetworkCallback` (onAvailable / onLost)
     * and from the dynamically registered
     * `WifiManager.NETWORK_STATE_CHANGED_ACTION` / `CONNECTIVITY_ACTION` receiver,
     * so a rule fires within a few hundred millis of joining a network. This is
     * the event path of task "Wi-Fi triggers are slow"; the 15 s tick stays as
     * the safety net.
     *
     * Every duplicate delivery of one connection is deduped by the **same latch
     * the tick uses** ([readWifiLatch] / [writeWifiLatch] mirror
     * `RuleScheduler.wifiLastSsidKey`), and the attempt itself still goes through
     * the normal [applyRulePipeline] per-slot gate: the callback, the broadcast
     * and the tick can all see one connection and only the first one writes a
     * wallpaper. The latch is written *before* the apply (exactly like
     * `RuleScheduler.evaluateWifi`), so a second delivery that is already queued
     * behind this one finds it set and skips; a failed write releases it through
     * [releaseConditionLatch], so the next tick can retry the same connection.
     *
     * A disconnect (or a connection to another SSID) clears the latch, so
     * reconnecting — even to the same network — is a new occurrence and applies
     * again. The SSID is read here, on the background thread, never from the
     * broadcast extras: the extras of `NETWORK_STATE_CHANGED_ACTION` may describe
     * an intermediate state, while `WifiManager.connectionInfo` is the state the
     * apply itself will see in [sampleTrigger].
     *
     * Returns how many rules applied, and always logs the one summary line
     * `event=wifi ssid=<ssid> applied=<n>` when at least one WiFi rule exists.
     * Runs on the caller's thread; [WallflowService] owns a single connectivity
     * worker for it.
     */
    fun evaluateWifiEvent(context: Context, reason: String): Int {
        val appContext = context.applicationContext
        val startedAt = SystemClock.elapsedRealtime()
        val wifiRules = readPersistedRules(appContext).filter { (_, config) ->
            isActiveRule(config) && triggerOf(config) == "wifi"
        }
        // An app with no wifi rule has nothing to evaluate and must not push an
        // event line into the ring every time the network flaps.
        if (wifiRules.isEmpty()) return 0

        val sample = ssidSample(appContext)
        val ssid = sample.ssid
        val shownSsid = when {
            ssid == null -> "unknown"
            ssid.isEmpty() -> "none"
            else -> ssid
        }

        var applied = 0
        if (ssid == null) {
            // The platform refused the read (missing location grant, hidden
            // name): log the exact reason once per rule and reason, and never
            // choose a wallpaper on a guess.
            val error = sample.error ?: "无法读取当前 Wi-Fi 名称"
            wifiRules.forEach { (ruleId, _) -> noteSsidFailureOnce(appContext, ruleId, error) }
        } else {
            val now = System.currentTimeMillis()
            wifiRules.forEach { (ruleId, config) ->
                try {
                    val target = triggerConfig(config).optString("ssid", "").trim()
                    val latched = readWifiLatch(appContext, ruleId)
                    val matches = ssid.isNotEmpty() && (target.isEmpty() || ssid == target)
                    if (!matches) {
                        // Not connected, or connected to an unwatched network:
                        // the watched connection ended, so its latch is cleared
                        // and the next connection to the target fires again.
                        if (latched.isNotEmpty()) {
                            writeWifiLatch(appContext, ruleId, "")
                        }
                        note(
                            "rule=$ruleId trigger=wifi source=$SOURCE_WIFI_EVENT " +
                                "step=event-wait " +
                                "connected=${if (ssid.isEmpty()) "none" else ssid} " +
                                "target=${if (target.isEmpty()) "any" else target}"
                        )
                        return@forEach
                    }
                    forgetSsidFailure(appContext, ruleId)
                    if (latched == ssid) {
                        // Same connection that already applied (the callback and
                        // the broadcast of one change, or the tick): the latch is
                        // the shared dedupe, so nothing is written twice.
                        note(
                            "rule=$ruleId trigger=wifi source=$SOURCE_WIFI_EVENT " +
                                "step=event-skip ssid=$ssid detail=already-fired"
                        )
                        return@forEach
                    }
                    // Latch before the apply, exactly like the scheduler's tick:
                    // a slow wallpaper write must not let the next duplicate of
                    // this connection decide "new connection" as well.
                    writeWifiLatch(appContext, ruleId, ssid)
                    if (applyRuleNow(appContext, ruleId, SOURCE_WIFI_EVENT, now).ok) {
                        applied += 1
                    }
                } catch (error: Throwable) {
                    // One broken rule must not stop the other wifi rules.
                    Log.e(TAG, "wifi event failed for $ruleId", error)
                    note(
                        "rule=$ruleId trigger=wifi source=$SOURCE_WIFI_EVENT result=failed " +
                            "detail=${describe(error).take(DETAIL_MAX)}"
                    )
                }
            }
        }

        // The event summary of task 3. Deliberately the whole line: the per-rule
        // `step=event-*` lines above explain the decision, this one proves the
        // event arrived and how much it applied.
        note("event=wifi ssid=$shownSsid applied=$applied")
        Log.i(
            TAG,
            "wifi event ($reason): ssid=$shownSsid applied=$applied " +
                "rules=${wifiRules.size} elapsedMs=${SystemClock.elapsedRealtime() - startedAt}"
        )
        return applied
    }

    /**
     * Evaluate every active `bluetooth` rule because an ACL connection was
     * established or torn down, right now.
     *
     * Called by [WallflowService]'s connectivity thread from the
     * `BluetoothDevice.ACTION_ACL_CONNECTED` / `ACTION_ACL_DISCONNECTED` receiver
     * (API 31+ needs the runtime `BLUETOOTH_CONNECT` grant to read a device name;
     * without it [WallflowService] passes the address as the label and the rule
     * simply does not match a configured name — never a guess).
     *
     * [deviceName] / [deviceAddress] identify the device; [connected] is false for
     * the disconnect broadcast. A connect matches a rule whose `config.name` is
     * empty (any device) or equal to the label (case-insensitive), then applies
     * once per connection: the persisted Bluetooth latch
     * ([readBluetoothLatch]) is the device of the connection that already applied,
     * and the disconnect clears it so reconnecting applies again.
     *
     * The apply goes through the same [applyRulePipeline] as every other trigger,
     * so the per-slot gate and the rotation bookkeeping are unchanged; the event
     * summary is `event=bluetooth name=<name> applied=<n>`.
     *
     * Returns how many rules applied. Runs on the caller's thread.
     */
    fun evaluateBluetoothEvent(
        context: Context,
        deviceName: String?,
        deviceAddress: String?,
        connected: Boolean,
        reason: String
    ): Int {
        val appContext = context.applicationContext
        val startedAt = SystemClock.elapsedRealtime()
        val bluetoothRules = readPersistedRules(appContext).filter { (_, config) ->
            isActiveRule(config) && triggerOf(config) == "bluetooth"
        }
        if (bluetoothRules.isEmpty()) return 0

        val name = deviceName?.trim().orEmpty()
        val address = deviceAddress?.trim().orEmpty()
        // The name is what a rule is configured with; the address is the honest
        // fallback when the platform refuses the name (no BLUETOOTH_CONNECT), and
        // it also keeps the log line informative.
        val label = name.ifEmpty { address }
        val shownName = label.ifEmpty { "unknown" }
        val now = System.currentTimeMillis()
        var applied = 0

        bluetoothRules.forEach { (ruleId, config) ->
            try {
                val target = triggerConfig(config).optString("name", "").trim()
                val latched = readBluetoothLatch(appContext, ruleId)
                if (!connected) {
                    // The connection ended: the next ACL connect — even of the
                    // same device — is a new connection and must apply again.
                    val sameDevice = label.isEmpty() || latched.equals(label, ignoreCase = true)
                    if (latched.isNotEmpty() && sameDevice) {
                        writeBluetoothLatch(appContext, ruleId, "")
                    }
                    note(
                        "rule=$ruleId trigger=bluetooth source=$SOURCE_BLUETOOTH_EVENT " +
                            "step=event-disconnected name=$shownName " +
                            "target=${if (target.isEmpty()) "any" else target}"
                    )
                    return@forEach
                }

                val matches = target.isEmpty() ||
                    (label.isNotEmpty() && target.equals(label, ignoreCase = true))
                if (!matches) {
                    note(
                        "rule=$ruleId trigger=bluetooth source=$SOURCE_BLUETOOTH_EVENT " +
                            "step=event-wait name=$shownName " +
                            "target=${if (target.isEmpty()) "any" else target}"
                    )
                    return@forEach
                }
                if (latched.isNotEmpty() && latched.equals(label, ignoreCase = true)) {
                    note(
                        "rule=$ruleId trigger=bluetooth source=$SOURCE_BLUETOOTH_EVENT " +
                            "step=event-skip name=$shownName detail=already-fired"
                    )
                    return@forEach
                }
                // Latch before the apply: the ACL broadcast can be delivered more
                // than once (an OEM repeating it), and the connect must still
                // apply one wallpaper.
                writeBluetoothLatch(appContext, ruleId, label)
                if (applyRuleNow(appContext, ruleId, SOURCE_BLUETOOTH_EVENT, now).ok) {
                    applied += 1
                }
            } catch (error: Throwable) {
                Log.e(TAG, "bluetooth event failed for $ruleId", error)
                note(
                    "rule=$ruleId trigger=bluetooth source=$SOURCE_BLUETOOTH_EVENT " +
                        "result=failed detail=${describe(error).take(DETAIL_MAX)}"
                )
            }
        }

        note("event=bluetooth name=$shownName applied=$applied")
        Log.i(
            TAG,
            "bluetooth event ($reason): connected=$connected name=$shownName " +
                "applied=$applied rules=${bluetoothRules.size} " +
                "elapsedMs=${SystemClock.elapsedRealtime() - startedAt}"
        )
        return applied
    }

    // ------------------------------------------------------------ screen events

    /**
     * Apply the next wallpaper of every rule whose trigger matches [event].
     *
     * This is what makes "每次亮屏切换" work while the app is backgrounded or
     * killed: the display going off is a system broadcast, not an app lifecycle
     * event, and the JS runtime may not even be alive. Because the write happens
     * while the screen is off, the user finds the new image on the next unlock.
     *
     * ACTION_SCREEN_OFF is handled **immediately**: the pulse is stamped and
     * handed to the dedicated screen worker here, on the receiver's thread, so the
     * apply starts before this call returns and the grid of the broadcast never
     * waits for a service tick. [receivedAt] is the receiver's own
     * `elapsedRealtime` stamp; the event log reports `queueMs=` from it, which is
     * the proof that the apply really started on the pulse instead of after a
     * prefetch / tick.
     *
     * The duplicate check also runs here and not in the job: a second
     * ACTION_SCREEN_OFF within [SCREEN_OFF_RAPID_CYCLE_MS] of the last accepted
     * one is only a **duplicate** when no wake happened in between
     * ([lastWakeSeenAt]). Without a wake the pulse is dropped before any work is
     * queued; with a wake it is a real lock → unlock → lock cycle, it rotates like
     * any other pulse, and only the redundant apply of an image that is already on
     * the wallpaper is skipped later ([duplicateImageAgeMs]). The persisted
     * backstop in [applyForScreenEvent] covers a pulse delivered to a restarted
     * process.
     *
     * SCREEN_ON is the one special case: it does not apply a wallpaper of its own
     * ([applyScreenOnFastpath]) — it joins the screen-off job still in flight and
     * only recovers a switch that never landed.
     *
     * The work runs on the screen executor, never on the main thread, so it is
     * also never queued behind a service tick. [onFinished] always runs exactly
     * once, on that worker thread.
     */
    fun runScreenEvent(
        context: Context,
        event: ScreenEvent,
        receivedAt: Long = SystemClock.elapsedRealtime(),
        action: String? = null,
        onFinished: () -> Unit = {}
    ) {
        val appContext = context.applicationContext
        val executor = screenExecutor ?: fallbackScreenExecutor
        val nowElapsed = if (receivedAt > 0L) receivedAt else SystemClock.elapsedRealtime()
        // The action of the broadcast that delivered this pulse, logged verbatim
        // in the receipt line (`broadcast action=… rules=…`). It is taken from
        // the intent and never reconstructed from the event, so the line names
        // exactly what the platform delivered.
        val broadcastAction = if (!action.isNullOrEmpty()) action else event.action

        // The duplicate check is decided **now**, on the receiver's thread: a slow
        // apply + prefetch of the first pulse must not make a second delivery of
        // the same pulse look like a new occurrence when its job eventually
        // starts. A wake (screen-on / unlock) since the previous off pulse proves
        // the display came back, so the pulse is a real lock → unlock → lock
        // cycle and not a duplicate: it rotates even while
        // [RuleScheduler.claimWakeSlot] still returns the previous pulse's slot
        // (its [WAKE_SLOT_SHARED_MS] debounce), which is what [rapidCycle] tells
        // the per-slot gate. Only a second pulse with **no** wake in between,
        // inside [SCREEN_OFF_RAPID_CYCLE_MS], is dropped here as a duplicate.
        var rapidCycle = false
        var pulseSeq = 0L
        if (event == ScreenEvent.SCREEN_OFF) {
            val previous = lastScreenOffPulseAt
            if (previous > 0L) {
                val gap = nowElapsed - previous
                if (lastWakeSeenAt > previous) {
                    // A real cycle: never collapse it, whatever the gap. The
                    // dedicated line is only worth writing while the scheduler's
                    // wake debounce could hand back the shared slot key.
                    rapidCycle = true
                    if (gap < WAKE_SLOT_SHARED_MS) {
                        note(
                            "event=screen source=$SOURCE_SCREEN_OFF step=rapid-cycle " +
                                "sinceOffMs=$gap detail=lock-unlock-rotates"
                        )
                    }
                } else if (gap < SCREEN_OFF_RAPID_CYCLE_MS) {
                    note(
                        "event=screen source=$SOURCE_SCREEN_OFF result=skipped " +
                            "detail=duplicate-pulse-${gap}ms"
                    )
                    // The duplicate is still a real receipt and gets its
                    // `broadcast action=… rules=…` line, but the pulse this one
                    // repeats owns the switch: nothing is applied here and the
                    // pending result is finished now. The receipt line is logged
                    // on the screen worker, so this receiver thread never touches
                    // the rule store.
                    val logJob = Runnable {
                        try {
                            noteScreenBroadcast(
                                broadcastAction,
                                event,
                                readPersistedRules(appContext),
                                detail = "duplicate-pulse"
                            )
                        } catch (error: Throwable) {
                            Log.e(TAG, "could not log the duplicate screen receipt", error)
                        }
                    }
                    if (!submitTo(executor, logJob)) {
                        Log.e(TAG, "could not queue the duplicate screen receipt log")
                    }
                    safeFinish(onFinished)
                    return
                }
            }
        } else {
            // A wake was seen. Stamped for SCREEN_ON (the display came back) and
            // for UNLOCK (the user is present, which also proves the display was
            // on): both make the next ACTION_SCREEN_OFF a new cycle.
            lastWakeSeenAt = nowElapsed
            // Persisted too: the backstop in [applyForScreenEvent] has to reach the
            // same verdict when the next pulse is delivered to a restarted
            // process. `apply()` updates the in-memory map synchronously, so the
            // job queued below already reads it.
            try {
                eventStore(appContext).edit()
                    .putLong(KEY_SCREEN_ON_AT, System.currentTimeMillis())
                    .apply()
            } catch (error: Throwable) {
                Log.e(TAG, "could not persist the wake stamp", error)
            }
        }

        // Stamped before the hand-off, on the receiver's thread: a following
        // SCREEN_ON must compare against this pulse even if its job has not
        // started yet, and the pending counter is what tells it to join.
        //
        // The wake lock is taken here too — at `t0`, before the job is queued —
        // because a `setBitmap` of a screen-sized bitmap costs about a second:
        // the device may suspend immediately after the broadcast, and honouring
        // the pulse must not depend on the job winning that race. The job owns
        // the actual apply; this lock only keeps the CPU alive from the receipt
        // until the event settled (bounded by [SCREEN_OFF_WAKE_LOCK_MS]).
        var screenOffLock: PowerManager.WakeLock? = null
        if (event == ScreenEvent.SCREEN_OFF) {
            lastScreenOffPulseAt = nowElapsed
            lastScreenOffAt = nowElapsed
            pulseSeq = screenOffPulseSeq.incrementAndGet()
            screenApplyInFlight.incrementAndGet()
            screenOffLock = acquireWakeLock(
                appContext,
                SCREEN_OFF_WAKE_LOCK_MS,
                SCREEN_OFF_WAKE_LOCK_TAG
            )
            note(
                "event=screen-off step=timeline t0=$nowElapsed " +
                    "wakeLock=${if (screenOffLock != null) "held" else "unavailable"}"
            )
        }
        // The wall-clock receipt of the pulse: persisted by the job as the start of
        // the off session, so both the persisted duplicate-pulse check and the
        // catch-up can compare against it after a process restart.
        val receivedAtWall = if (event == ScreenEvent.SCREEN_OFF) System.currentTimeMillis() else 0L
        val pendingWhenReceived = event == ScreenEvent.SCREEN_ON && screenApplyInFlight.get() > 0
        val lockForJob = screenOffLock
        val job = Runnable {
            try {
                // Read the rule set once, on the worker: the receipt line needs
                // the number of parsed rules and the apply needs the payloads
                // themselves, so the two can never disagree.
                val rules = readPersistedRules(appContext)
                noteScreenBroadcast(broadcastAction, event, rules)
                when (event) {
                    ScreenEvent.SCREEN_ON ->
                        applyScreenOnFastpath(appContext, pendingWhenReceived, rules)
                    else -> applyForScreenEvent(
                        appContext,
                        event,
                        receivedAtWall,
                        pulseSeq,
                        nowElapsed,
                        lockForJob,
                        rules,
                        rapidCycle = rapidCycle
                    )
                }
            } catch (error: Throwable) {
                Log.e(TAG, "screen event ${event.trigger} failed", error)
            } finally {
                if (event == ScreenEvent.SCREEN_OFF) {
                    screenApplyInFlight.decrementAndGet()
                    // Safety net for the early returns of applyForScreenEvent (no
                    // rules / no matching rule); the normal path already released
                    // it when the apply settled.
                    releaseWakeLock(lockForJob)
                }
                safeFinish(onFinished)
            }
        }

        if (!submitTo(executor, job)) {
            if (event == ScreenEvent.SCREEN_OFF) {
                screenApplyInFlight.decrementAndGet()
                releaseWakeLock(lockForJob)
            }
            safeFinish(onFinished)
        }
    }

    /**
     * Log the receipt of a screen broadcast that maps to **no** [ScreenEvent].
     *
     * [ScreenOnReceiver] only declares three actions, so this is the defensive
     * path for an unexpected delivery (an OEM build, another component targeting
     * the receiver). It still produces the same `broadcast action=… rules=…`
     * line as a known action, with `detail=unsupported-action`, so a receipt can
     * never be invisible in the transcript. The work is queued on the screen
     * worker and [onFinished] runs there, exactly like a normal event.
     */
    fun noteUnsupportedScreenBroadcast(
        context: Context,
        action: String?,
        onFinished: () -> Unit = {}
    ) {
        val appContext = context.applicationContext
        val executor = screenExecutor ?: fallbackScreenExecutor
        val job = Runnable {
            try {
                noteScreenBroadcast(
                    action,
                    null,
                    readPersistedRules(appContext),
                    detail = "unsupported-action"
                )
            } catch (error: Throwable) {
                Log.e(TAG, "could not log the unsupported screen receipt", error)
            } finally {
                safeFinish(onFinished)
            }
        }

        if (!submitTo(executor, job)) safeFinish(onFinished)
    }

    /**
     * The proof-of-delivery line of [ScreenOnReceiver]: `broadcast action=<action>
     * rules=<n>`.
     *
     * It is written for **every** delivery — screen-off, screen-on, unlock, a
     * duplicate pulse and an unsupported action — on the screen worker, after the
     * persisted rules were read. It is deliberately independent of the `event=…`
     * summaries: those explain what the engine *did*, this line only says that
     * the platform really delivered the broadcast, and how many rule payloads
     * were parsed at that moment. When the line is missing, the broadcast never
     * reached [ScreenOnReceiver] (force-stop, a manifest / merge problem); when
     * it says `rules=0`, the pulse arrived but the rule store is empty.
     *
     * The first rule payload of the process is dumped once as `persisted=<json>`
     * ([notePersistedOnce]): an `unlock` rule that is persisted under a different
     * trigger key is exactly the failure this line makes visible.
     */
    private fun noteScreenBroadcast(
        action: String?,
        event: ScreenEvent?,
        rules: Map<String, JSONObject>,
        detail: String? = null
    ) {
        val label = action?.takeIf { it.isNotEmpty() } ?: event?.action ?: "unknown"
        note(
            "broadcast action=$label rules=${rules.size}" +
                (if (detail.isNullOrBlank()) "" else " detail=$detail")
        )
        notePersistedOnce(rules)
    }

    /**
     * Dump the parsed payload of the first persisted rule **once per process**
     * (`persisted=<json>`).
     *
     * The unlock / screen trigger regression this transcript has to explain is
     * almost always a payload shape mismatch: the `trigger` sits under another
     * key, or is an `ACTION_USER_PRESENT` name, and the naive
     * `config.optString("trigger")` then matches nothing. The dump shows the real
     * JSON, and the `persisted-trigger key=… value=… resolved=…` line beside it
     * shows what [triggerOf] decided, so the mismatch is visible without a
     * debugger. Truncated at [PERSISTED_DUMP_MAX] characters (a rotation can
     * carry many image ids) and only written when at least one rule exists.
     */
    private fun notePersistedOnce(rules: Map<String, JSONObject>) {
        val first = rules.entries.firstOrNull() ?: return
        if (!persistedRuleDumped.compareAndSet(false, true)) return
        val json = first.value.toString()
        val shown = if (json.length > PERSISTED_DUMP_MAX) {
            json.take(PERSISTED_DUMP_MAX) + "…(truncated ${json.length} chars)"
        } else {
            json
        }
        note("rule=${first.key} persisted=$shown")
        val key = TRIGGER_KEYS.firstOrNull { first.value.has(it) } ?: "none"
        note(
            "rule=${first.key} persisted-trigger key=$key " +
                "value=${first.value.opt(key)} " +
                "resolved=${triggerOf(first.value) ?: "none"} " +
                "keys=${first.value.keys().asSequence().toList().take(12)}"
        )
    }

    /**
     * The persisted rule payloads, read without ever throwing: a receipt line
     * with `rules=0` is better than a receiver that dies before logging.
     */
    private fun readPersistedRules(context: Context): Map<String, JSONObject> = try {
        RuleScheduler.readConfigs(context)
    } catch (error: Throwable) {
        Log.e(TAG, "could not read the persisted rule payloads", error)
        emptyMap()
    }

    /**
     * ACTION_SCREEN_ON: finish what the screen-off pulse started instead of
     * starting a second rotation.
     *
     *  - The job runs on the same single screen thread as the screen-off apply,
     *    so an in-flight apply is **joined** by construction: by the time this
     *    runs, the pending `setBitmap` has settled and the finished bitmap sits in
     *    [screenBitmaps].
     *  - When an apply was still in flight when this pulse arrived
     *    ([pendingWhenReceived]), it owns this switch: this path starts **no**
     *    second apply and only logs `joined-on-wake total=…ms`. A second write
     *    here would rotate the wallpaper twice for one wake-up, and aborting the
     *    in-flight write (the old bug) would lose the switch entirely.
     *  - If that apply wrote a wallpaper after [lastScreenOffAt], this pulse is
     *    already covered and nothing is applied — the screen coming back must not
     *    rotate twice.
     *  - If it did not (the apply failed, the process was killed, the broadcast
     *    was missed) and the last write is older than [SCREEN_ON_RECOVERY_MS],
     *    the next image is applied right away so the user does not keep looking
     *    at the old one. Such an apply still goes through the normal gate /
     *    bookkeeping pipeline ([applyRuleNow]) under
     *    [SOURCE_SCREEN_ON_FASTPATH], so the cursor and the slot stay correct,
     *    and the following image is prefetched like after any other apply.
     *
     * Every outcome logs a line carrying `source=screen-on-fastpath`.
     */
    private fun applyScreenOnFastpath(
        context: Context,
        pendingWhenReceived: Boolean,
        rules: Map<String, JSONObject>
    ) {
        val now = SystemClock.elapsedRealtime()
        if (lastScreenOnFastpathAt > 0L && now - lastScreenOnFastpathAt < MIN_SCREEN_GAP_MS) {
            note(
                "event=screen source=$SOURCE_SCREEN_ON_FASTPATH result=skipped " +
                    "detail=duplicate-${now - lastScreenOnFastpathAt}ms"
            )
            return
        }
        lastScreenOnFastpathAt = now

        if (pendingWhenReceived) {
            // The screen-off apply was still in flight when this pulse arrived, so
            // it already decided the wallpaper of this wake-up. It is deliberately
            // **never aborted** — a `setBitmap` costs about a second and cutting it
            // short is what lost the switch on a fast lock / unlock. This job runs
            // on the same single screen thread, so by now that apply has settled;
            // report its real total.
            val total = lastScreenOffApplyTotalMs
            note(
                "event=screen source=$SOURCE_SCREEN_ON_FASTPATH result=joined " +
                    "detail=joined-on-wake total=${if (total >= 0L) total else -1}ms " +
                    "waitMs=${(now - lastScreenOffAt).coerceAtLeast(0L)}ms " +
                    "image=${lastScreenOffApplyImage ?: lastAppliedId ?: "unknown"}"
            )
            return
        }

        if (rules.isEmpty()) {
            noteMissingRules(ScreenEvent.SCREEN_ON)
            return
        }
        noPersistedRulesLogged.set(false)

        val matching = rules.filter { (_, config) ->
            isActiveRule(config) && triggerOf(config) == ScreenEvent.SCREEN_ON.trigger
        }
        if (matching.isEmpty()) {
            note("no-match trigger=${ScreenEvent.SCREEN_ON.trigger} n=${rules.size}")
            note(
                "event=screen source=$SOURCE_SCREEN_ON_FASTPATH result=skipped " +
                    "detail=no-matching-rule"
            )
            return
        }

        val appliedAt = lastAppliedAt
        val appliedForThisPulse = lastScreenOffAt > 0L && appliedAt > lastScreenOffAt
        if (appliedForThisPulse) {
            // The pending apply was finished while this job waited for its turn.
            note(
                "event=screen source=$SOURCE_SCREEN_ON_FASTPATH result=skipped " +
                    "detail=applied-since-screen-off image=${lastAppliedId ?: "unknown"} " +
                    "ageMs=${now - appliedAt}"
            )
            return
        }

        val age = if (appliedAt > 0L) now - appliedAt else -1L
        if (age in 0L until SCREEN_ON_RECOVERY_MS) {
            note(
                "event=screen source=$SOURCE_SCREEN_ON_FASTPATH result=skipped " +
                    "detail=fresh-apply ageMs=$age image=${lastAppliedId ?: "unknown"}"
            )
            return
        }

        // A new wake slot: the fastpath is finishing a pulse that never applied,
        // so its own counter is correct. Inside the wake debounce the scheduler
        // hands back the screen-off slot, and the slot gate in applyRuleNow then
        // keeps a duplicate delivery from rotating twice.
        val wakeSlot = RuleScheduler.claimWakeSlot(context)
        val started = SystemClock.elapsedRealtime()
        var applied = 0
        var attempted = 0
        val prefetches = ArrayList<ScreenPrefetch>(matching.size)
        matching.forEach { (ruleId, config) ->
            attempted += 1
            try {
                // One broken rule must not stop the other screen rules.
                if (applyRuleNow(context, ruleId, SOURCE_SCREEN_ON_FASTPATH, wakeSlot).ok) {
                    applied += 1
                    // The recovery write moved the cursor, so rebuild the plan
                    // from the state it committed and warm the image of the next
                    // screen-off: a recovered switch must leave the device on the
                    // same zero-decode fast path as a broadcast one.
                    planNextScreenSwitch(context, ruleId, config)?.let(prefetches::add)
                }
            } catch (error: Throwable) {
                Log.e(TAG, "rule $ruleId failed on screen-on", error)
            }
        }

        // The wake itself must not sit behind a decode: the prefetch only runs
        // after every recovery apply settled, exactly like the screen-off path.
        // A newer screen-off pulse aborts it instead of being delayed by it.
        if (prefetches.isNotEmpty()) {
            prefetchScreenBitmaps(context, prefetches, screenOffPulseSeq.get())
        }

        val elapsed = SystemClock.elapsedRealtime() - started
        if (applied > 0) {
            note(
                "event=screen source=$SOURCE_SCREEN_ON_FASTPATH result=ok " +
                    "applied=$applied slot=wake:$wakeSlot ageMs=$age " +
                    "pending=$pendingWhenReceived elapsedMs=$elapsed"
            )
        } else {
            note(
                "event=screen source=$SOURCE_SCREEN_ON_FASTPATH result=failed " +
                    "attempted=$attempted ageMs=$age elapsedMs=$elapsed"
            )
        }
    }

    /**
     * Finish a screen-off switch whose ACTION_SCREEN_OFF broadcast was lost
     * because the process was killed, when an alarm / service restart brings the
     * process back **while the display is still off**.
     *
     * This is the "the switch must still happen" path of the screen rule. A
     * `screen` rule has no alarm of its own, so a process that died around the
     * screen-off pulse is normally only revived by a later clock alarm, the 1 s
     * task-removal restart or a sticky restart. At that moment the display may
     * still be off — the user has not looked at the phone — and without this path
     * the missed switch would not be applied until the *next* screen-off, i.e. the
     * user would keep seeing the old image for a whole cycle.
     *
     * Deliberately **not** an Activity-resume path: [MainActivity] never calls
     * this, and even a future caller cannot turn a resume into a switch because
     * [applyScreenOffCatchup] refuses to run unless `PowerManager.isInteractive`
     * is false. An interactive display is exactly a user who is looking at the
     * phone, so the moment they look the switch is over — nothing is applied
     * behind their back.
     *
     * Deduplication:
     *  - the current off session is persisted by the accepted ACTION_SCREEN_OFF
     *    ([KEY_SCREEN_OFF_SESSION_AT]); one session is caught up at most once
     *    ([KEY_SCREEN_OFF_CATCHUP_SESSION]),
     *  - a rule whose `lastFireAt` is at or after the session start already applied
     *    for this display-off, so it is skipped image-exact rather than rotated
     *    twice,
     *  - an in-flight screen-off apply is left to finish its own work.
     *
     * The apply runs on the screen worker, holds a wake lock for the event and a
     * second one across decode / `setBitmap` per image, and prefetches the image
     * of the *next* switch afterwards, so a caught-up device is back on the same
     * fast path as a normal pulse.
     */
    fun catchUpScreenOff(
        context: Context,
        reason: String,
        onFinished: () -> Unit = {}
    ) {
        val appContext = context.applicationContext
        val executor = screenExecutor ?: fallbackScreenExecutor
        val job = Runnable {
            try {
                applyScreenOffCatchup(appContext, reason)
            } catch (error: Throwable) {
                // Never let a catch-up take the service start down with it.
                Log.e(TAG, "screen-off catch-up failed", error)
                note(
                    "event=screen source=$SOURCE_SCREEN_OFF_CATCHUP result=failed " +
                        "reason=$reason detail=${describe(error).take(DETAIL_MAX)}"
                )
            } finally {
                safeFinish(onFinished)
            }
        }

        if (!submitTo(executor, job)) safeFinish(onFinished)
    }

    /**
     * The body of [catchUpScreenOff]; runs on the single screen worker.
     *
     * Every exit logs exactly one line carrying `source=screen-off-catchup` and
     * the [reason] the keeper started for, so the self-check screen can tell a
     * caught-up switch from a broadcast one.
     */
    private fun applyScreenOffCatchup(context: Context, reason: String) {
        // A resumed Activity implies an interactive display. Checking the real
        // power state (and refusing on an unreadable one) is what makes "never on
        // Activity resume" a property of this code and not of its callers.
        if (!isScreenOff(context)) {
            note(
                "event=screen source=$SOURCE_SCREEN_OFF_CATCHUP result=skipped " +
                    "reason=$reason detail=screen-interactive"
            )
            return
        }

        val rules = RuleScheduler.readConfigs(context)
        if (rules.isEmpty()) {
            note(
                "event=screen source=$SOURCE_SCREEN_OFF_CATCHUP result=skipped " +
                    "reason=$reason detail=no-persisted-rules"
            )
            return
        }
        noPersistedRulesLogged.set(false)

        val matching = rules.filter { (_, config) ->
            isActiveRule(config) && triggerOf(config) == ScreenEvent.SCREEN_OFF.trigger
        }
        if (matching.isEmpty()) {
            note(
                "event=screen source=$SOURCE_SCREEN_OFF_CATCHUP result=skipped " +
                    "reason=$reason detail=no-matching-rule"
            )
            return
        }

        // The pulse job of this same process is still queued / running: it owns
        // the switch, and it will prefetch the following image too.
        if (screenApplyInFlight.get() > 0) {
            note(
                "event=screen source=$SOURCE_SCREEN_OFF_CATCHUP result=skipped " +
                    "reason=$reason detail=apply-in-flight"
            )
            return
        }

        val store = eventStore(context)
        val now = System.currentTimeMillis()
        val storedSession = store.getLong(KEY_SCREEN_OFF_SESSION_AT, 0L)
        // No pulse was ever recorded (the process was killed before it could
        // stamp one, or the rule was persisted afterwards): the current off
        // period starts now. It is persisted before the work so a second restart
        // during the same period sees the same session instead of a new one. The
        // pulse time is stamped too: a broadcast of this same pulse that was still
        // on its way (the process can be started by it) then lands inside the
        // duplicate window — no wake in between — and cannot rotate a second time.
        //
        // A stored session only describes the *current* display-off while no wake
        // was recorded after it. A wake stamp newer than the session means the
        // display came back and went off again after that pulse (the process was
        // killed around it), so the stored session belongs to the previous
        // display-off: re-using it would compare against the wrong start and,
        // once the earlier session was settled, skip this missed switch forever.
        // A stale session is therefore replaced by this catch-up's own time
        // instead of being treated as the session to settle.
        val wakeAt = store.getLong(KEY_SCREEN_ON_AT, 0L)
        val sessionIsCurrent = storedSession > 0L && wakeAt <= storedSession
        val session = if (sessionIsCurrent) storedSession else now
        if (!sessionIsCurrent) {
            try {
                store.edit()
                    .putLong(KEY_SCREEN_OFF_SESSION_AT, session)
                    .putLong(KEY_SCREEN_OFF_PULSE_AT, session)
                    .apply()
            } catch (error: Throwable) {
                Log.e(TAG, "could not persist the catch-up off session", error)
            }
        }
        if (store.getLong(KEY_SCREEN_OFF_CATCHUP_SESSION, 0L) == session) {
            note(
                "event=screen source=$SOURCE_SCREEN_OFF_CATCHUP result=skipped " +
                    "reason=$reason detail=already-caught-up session=$session"
            )
            return
        }

        // The pulse this replaces arrived just before the display could suspend;
        // hold the CPU for the whole (bounded) event, exactly like the broadcast
        // path, so the write is not cut in half by the device sleeping again.
        val wakeLock = acquireWakeLock(context, SCREEN_OFF_WAKE_LOCK_MS, SCREEN_OFF_WAKE_LOCK_TAG)
        val started = SystemClock.elapsedRealtime()
        try {
            val wakeSlot = RuleScheduler.claimWakeSlot(context)
            var applied = 0
            var covered = 0
            var attempted = 0
            val prefetches = ArrayList<ScreenPrefetch>(matching.size)

            matching.forEach { (ruleId, config) ->
                attempted += 1
                try {
                    // A rule that applied at or after the session start already
                    // wrote the wallpaper of this display-off; applying again
                    // would skip an image the user never saw. The comparison uses
                    // the session that was actually chosen above: when a stale
                    // session was replaced by the catch-up's own time, none of the
                    // earlier writes belong to this display-off.
                    val lastFire = RuleScheduler.readLastFireAt(context, ruleId)
                    if (lastFire >= session) {
                        covered += 1
                        note(
                            "rule=$ruleId step=catchup-skip image-already-applied " +
                                "session=$session lastFireAt=$lastFire"
                        )
                        return@forEach
                    }

                    val ids = readIds(config)
                    val mode = config.optString("mode", "sequence")
                    val screen = RuleScheduler.screenScope(config)
                    // The prefetched bitmap of the following image died with the
                    // process, so this is the cold path: plan the pick from the
                    // persisted cursor and decode it once.
                    val planned = screenPickFor(context, ruleId, ids, mode, screen)
                    val attempt = applyRuleNow(
                        context,
                        ruleId,
                        SOURCE_SCREEN_OFF_CATCHUP,
                        wakeSlot,
                        planned
                    )
                    if (attempt.ok) {
                        applied += 1
                        // Leave the device on the same fast path as a normal
                        // pulse: the next switch must be one cached setBitmap.
                        planNextScreenSwitch(context, ruleId, config)?.let(prefetches::add)
                    } else {
                        clearScreenPlan(planKey(ruleId, screen))
                    }
                } catch (error: Throwable) {
                    Log.e(TAG, "rule $ruleId failed on the screen-off catch-up", error)
                }
            }

            val applyElapsed = SystemClock.elapsedRealtime() - started
            if (prefetches.isNotEmpty()) {
                prefetchScreenBitmaps(context, prefetches, screenOffPulseSeq.get())
            }
            val prefetchElapsed = SystemClock.elapsedRealtime() - started - applyElapsed

            // One session is settled once every matching rule applied (or was
            // already applied by the broadcast). A rule that failed leaves the
            // marker alone on purpose: the next start retries the same session
            // instead of losing the switch. The per-rule `lastFireAt` check above
            // makes that retry apply only the rules that are still owed one.
            val settled = covered + applied >= matching.size
            if (settled) {
                try {
                    store.edit()
                        .putLong(KEY_SCREEN_OFF_CATCHUP_SESSION, session)
                        .apply()
                } catch (error: Throwable) {
                    Log.e(TAG, "could not record the catch-up off session", error)
                }
            }
            val result = if (settled) "ok" else "failed"
            note(
                "event=screen source=$SOURCE_SCREEN_OFF_CATCHUP result=$result " +
                    "reason=$reason applied=$applied covered=$covered attempted=$attempted " +
                    "slot=wake:$wakeSlot sessionAgeMs=${now - session} " +
                    "applyMs=$applyElapsed prefetchMs=$prefetchElapsed"
            )
        } finally {
            releaseWakeLock(wakeLock)
        }
    }

    /**
     * The screen-event body; runs on the single screen worker.
     *
     * ACTION_SCREEN_OFF first persists the pulse as the start of the current
     * display-off session and then applies **before** any prefetch. The persisted
     * pulse time is the backstop of the duplicate-pulse check
     * ([SCREEN_OFF_RAPID_CYCLE_MS]) for a broadcast delivered to a restarted
     * process; the in-memory check in [runScreenEvent] already rejected the
     * same-process case. The persisted wake stamp ([KEY_SCREEN_ON_AT]) keeps the
     * two verdicts equal: a wake after the previous pulse means the display came
     * back, so this off pulse is a real new switch and rotates. The session start
     * is what [applyScreenOffCatchup] compares a rule's last write against, so a
     * service restart during the same off period can neither skip the switch nor
     * rotate twice.
     *
     * [rapidCycle] is the receipt-time verdict of a lock → unlock → lock cycle:
     * a wake was seen between this pulse and the previous one. It is forwarded to
     * the pipeline so the wake slot — which the scheduler deliberately does not
     * advance inside its own [WAKE_SLOT_SHARED_MS] debounce — cannot swallow the
     * second, real switch.
     *
     * UNLOCK keeps the completion-based [MIN_SCREEN_GAP_MS] guard: the 2 s window
     * is per event kind, so a screen-off / unlock pair may each fire its own rule
     * while the same pulse delivered twice (the manifest and the dynamic
     * registration, an OEM repeating the broadcast) only applies once.
     */
    private fun applyForScreenEvent(
        context: Context,
        event: ScreenEvent,
        receivedAtWall: Long,
        pulseSeq: Long,
        receivedAtElapsed: Long,
        wakeLock: PowerManager.WakeLock?,
        rules: Map<String, JSONObject>,
        rapidCycle: Boolean = false
    ) {
        // The rule set was read on the screen worker, right before the receipt
        // line was logged (`broadcast action=… rules=…`), so the count in the
        // transcript and the payloads filtered here can never disagree. An empty
        // set is still the one outcome the engine cannot act on, and it is
        // exactly what a force-stop leaves behind. Say so once (see
        // [noteMissingRules]); a decode failure would otherwise be the only guess
        // left on the self-check screen.
        if (rules.isEmpty()) {
            val hasPersisted = try {
                RuleScheduler.hasActiveRules(context)
            } catch (error: Throwable) {
                Log.e(TAG, "could not read the persisted rule ids", error)
                false
            }
            if (hasPersisted) {
                // Ids are there but no payload could be parsed: a different bug.
                note(
                    "event=${event.trigger} source=${event.source} result=skipped " +
                        "detail=no-readable-rules"
                )
            } else {
                noteMissingRules(event)
            }
            // No rule can match when nothing was parsed. The line names the
            // trigger the broadcast maps to, so "unlock never fires" is
            // distinguishable from "the unlock rule is not persisted".
            note("no-match trigger=${event.trigger} n=0")
            // Even "nothing to do" proves the unlock broadcast reached the engine:
            // the self-check line must exist for every outcome (see
            // [noteUserPresent]).
            if (event == ScreenEvent.UNLOCK) {
                noteUserPresent(
                    0,
                    0,
                    if (hasPersisted) "no-readable-rules" else "no-persisted-rules"
                )
            }
            return
        }
        // A rule set is back: the next empty set is worth explaining again.
        noPersistedRulesLogged.set(false)

        val store = eventStore(context)
        val now = System.currentTimeMillis()
        // The accepted pulse's receipt, in wall-clock time: the start of this
        // display-off session. 0 for the events that have no session (unlock).
        val pulseAt = if (event == ScreenEvent.SCREEN_OFF) {
            if (receivedAtWall > 0L) receivedAtWall else now
        } else {
            0L
        }
        if (event == ScreenEvent.SCREEN_OFF) {
            // Persisted half of the duplicate-pulse check: a second delivery of
            // one off pulse that reached a process restarted in between must not
            // rotate. The distance is compared in both directions — a catch-up
            // that ran before the pulse broadcast of the very same display-off
            // (the process can be started by it) stamps its own time, and that
            // pulse is also this session's one and only switch.
            //
            // A **wake** after the previous pulse changes the verdict: the display
            // came back, so this is a real lock → unlock → lock cycle and it
            // rotates, exactly like the in-memory check in [runScreenEvent]. The
            // wake stamp is written at receipt, so it also survives the restart
            // this branch is about.
            val previousPulse = store.getLong(KEY_SCREEN_OFF_PULSE_AT, 0L)
            val sincePrevious = pulseAt - previousPulse
            val wakeSince = store.getLong(KEY_SCREEN_ON_AT, 0L)
            val duplicatePulse = !rapidCycle &&
                previousPulse > 0L &&
                wakeSince <= previousPulse &&
                sincePrevious > -SCREEN_OFF_RAPID_CYCLE_MS &&
                sincePrevious < SCREEN_OFF_RAPID_CYCLE_MS
            if (duplicatePulse) {
                note(
                    "event=${event.trigger} source=${event.source} result=skipped " +
                        "detail=duplicate-pulse-" +
                        "${if (sincePrevious < 0L) -sincePrevious else sincePrevious}ms"
                )
                return
            }
            // Accepted pulse: its receipt is both the duplicate-pulse reference
            // and the start of this display-off session. Written synchronously
            // and before the decode, so a process killed half-way through the
            // write still leaves the session behind for [catchUpScreenOff].
            try {
                store.edit()
                    .putLong(KEY_SCREEN_OFF_PULSE_AT, pulseAt)
                    .putLong(KEY_SCREEN_OFF_SESSION_AT, pulseAt)
                    .commit()
            } catch (error: Throwable) {
                Log.e(TAG, "could not persist the screen-off session", error)
            }
        } else {
            // Every other event kind keeps the completion-based duplicate guard:
            // two deliveries of one unlock pulse are the same pulse.
            val last = store.getLong(lastEventKey(event), 0L)
            if (last > 0L && now - last < MIN_SCREEN_GAP_MS) {
                note(
                    "event=${event.trigger} source=${event.source} result=skipped " +
                        "detail=${now - last}ms-after-previous"
                )
                if (event == ScreenEvent.UNLOCK) {
                    // The rule list was read, so report how many of them this
                    // pulse would have applied even though it is a duplicate.
                    noteUserPresent(
                        rules.count { (_, config) ->
                            isActiveRule(config) && triggerOf(config) == event.trigger
                        },
                        0,
                        "duplicate-pulse"
                    )
                }
                return
            }
        }

        // Only an **active** rule of this trigger kind may be applied: presence
        // in the scheduler's store is the active flag (`syncRules` writes the
        // enabled set), and a payload that carries an explicit flag is honoured
        // too ([isActiveRule]). A trigger stored under another key is resolved by
        // [triggerOf], so a payload shape change cannot silently turn an `unlock`
        // rule into "no rule matches".
        val matching = rules.filter { (_, config) ->
            isActiveRule(config) && triggerOf(config) == event.trigger
        }
        if (matching.isEmpty()) {
            // The line that separates "the broadcast arrived but nothing is
            // configured for it" from "the broadcast never arrived" (then even
            // the `broadcast action=… rules=…` line above is missing). n is the
            // number of *parsed* rules, so an entirely unreadable payload shows
            // up as well.
            note("no-match trigger=${event.trigger} n=${rules.size}")
            note(
                "event=${event.trigger} source=${event.source} result=skipped " +
                    "detail=no-matching-rule"
            )
            if (event == ScreenEvent.UNLOCK) {
                noteUserPresent(0, 0, "no-matching-rule")
            }
            return
        }

        // The PARTIAL wake lock of this event was taken by [runScreenEvent] on the
        // receiver's thread at `t0`, before this job was queued: a screen-off
        // pulse arrives just before the device may suspend, and the write must
        // not wait for the job to win that race. It never turns the display back
        // on, it is released at the end of this function (and again, harmlessly,
        // by the job's `finally` for the early returns above).

        // Declared before the try so the ACTION_USER_PRESENT self-check line in
        // the `finally` still reports real counts when the rule loop throws: an
        // unlock pulse must always leave its `event=user-present rules=…
        // applied=…` line behind.
        var applied = 0
        try {
            // One pulse has one slot: the persisted counter does not advance for
            // a second delivery of the same pulse, so the slot gate in
            // applyRuleNow keeps the two registrations (and an OEM repeating the
            // broadcast) from applying two wallpapers. A real lock → unlock →
            // lock cycle shares that slot too — the scheduler's debounce is
            // 2 s — so [rapidCycle] tells the pipeline to rotate anyway; the
            // duplicate deliveries are already gone at receipt.
            val wakeSlot = RuleScheduler.claimWakeSlot(context)
            val eventStart = SystemClock.elapsedRealtime()

            var attempted = 0
            var appliedImage: String? = null
            val prefetches = ArrayList<ScreenPrefetch>(matching.size)
            matching.forEach { (ruleId, config) ->
                attempted += 1
                try {
                    val ids = readIds(config)
                    val mode = config.optString("mode", "sequence")
                    val screen = RuleScheduler.screenScope(config)
                    // The pick of the plan the previous pulse built: its bitmap is
                    // already in [screenBitmaps], so this apply starts with
                    // `setBitmap` instead of a decode. Without a plan (first pulse,
                    // process restart, edited rule) the pick is peeked as before.
                    val planned = if (event == ScreenEvent.SCREEN_OFF) {
                        screenPickFor(context, ruleId, ids, mode, screen)
                    } else {
                        null
                    }
                    // The apply runs **now**, before any decode of the following
                    // image: the wallpaper has to be on the surface before the
                    // display comes back, and the prefetch below must never sit in
                    // front of it. One broken rule must not stop the other screen
                    // rules. `t0` travels with the attempt so the `setBitmap`
                    // lines can report the real delay since the pulse.
                    val attempt = applyRuleNow(
                        context,
                        ruleId,
                        event.source,
                        wakeSlot,
                        planned,
                        screenOffAt = if (event == ScreenEvent.SCREEN_OFF) receivedAtElapsed else 0L,
                        rapidCycle = rapidCycle
                    )
                    if (attempt.ok) {
                        applied += 1
                        appliedImage = attempt.wallpaperId ?: appliedImage
                        if (event == ScreenEvent.SCREEN_OFF) {
                            // The cursor moved: plan the image the **next** pulse
                            // will apply, from the state that write just committed,
                            // and warm its bitmap ([planNextScreenSwitch]).
                            planNextScreenSwitch(context, ruleId, config)?.let(prefetches::add)
                        }
                    } else if (event == ScreenEvent.SCREEN_OFF) {
                        // Nothing was written, so the persisted cursor did not
                        // move and a plan built from it would be a guess.
                        clearScreenPlan(planKey(ruleId, screen))
                    }
                } catch (error: Throwable) {
                    Log.e(TAG, "rule $ruleId failed on ${event.trigger}", error)
                }
            }

            // The following image is decoded / pre-scaled only after every rule
            // of this pulse applied: a prefetch in front of an apply is exactly
            // the latency this path must not have. [applyElapsed] is therefore the
            // number the "under 400 ms" target is about; the prefetch time is
            // reported next to it, never inside it.
            val applyElapsed = SystemClock.elapsedRealtime() - eventStart
            // Total from the ACTION_SCREEN_OFF receipt (`t0`) to the end of the
            // rule loop: the number a following ACTION_SCREEN_ON reports as
            // `joined-on-wake total=…ms`.
            val totalElapsed = if (receivedAtElapsed > 0L) {
                SystemClock.elapsedRealtime() - receivedAtElapsed
            } else {
                -1L
            }
            if (event == ScreenEvent.SCREEN_OFF) {
                lastScreenOffApplyTotalMs = totalElapsed
                lastScreenOffApplyImage = appliedImage
            }
            if (prefetches.isNotEmpty()) prefetchScreenBitmaps(context, prefetches, pulseSeq)
            val prefetchElapsed = SystemClock.elapsedRealtime() - eventStart - applyElapsed
            // How long the pulse waited between the receiver taking it and the
            // first stage of the apply running. It is the "the switch starts on
            // the pulse, not behind a tick / prefetch" number of the self-check.
            val queueMs = if (receivedAtElapsed > 0L) {
                SystemClock.elapsedRealtime() - receivedAtElapsed
            } else {
                -1L
            }

            when {
                applied > 0 -> {
                    // Stamped only after a real write, so an event that matched no
                    // rule (or failed) never swallows the next pulse. A screen-off
                    // write also settles its display-off session here: the catch-up
                    // path then never re-applies a session the broadcast already
                    // handled, even if the process died before the rule's own
                    // `lastFireAt` was persisted.
                    val editor = store.edit()
                        .putLong(lastEventKey(event), System.currentTimeMillis())
                    // Settle the session only when every matching rule applied:
                    // a rule that failed is left for the catch-up retry, which
                    // checks each rule's own `lastFireAt`.
                    if (pulseAt > 0L && applied >= attempted) {
                        editor.putLong(KEY_SCREEN_OFF_CATCHUP_SESSION, pulseAt)
                    }
                    editor.apply()
                    note(
                        "event=${event.trigger} source=${event.source} result=ok " +
                            "applied=$applied slot=wake:$wakeSlot " +
                            "applyMs=$applyElapsed prefetchMs=$prefetchElapsed queueMs=$queueMs" +
                            timelineSuffix(event, receivedAtElapsed, totalElapsed)
                    )
                }
                else -> note(
                    "event=${event.trigger} source=${event.source} result=failed " +
                        "attempted=$attempted applyMs=$applyElapsed queueMs=$queueMs" +
                        timelineSuffix(event, receivedAtElapsed, totalElapsed)
                )
            }
        } finally {
            // The one line the self-check screen greps for to prove an unlock
            // pulse was received *and* what it did, whatever the outcome — also
            // when the rule loop above threw.
            if (event == ScreenEvent.UNLOCK) {
                noteUserPresent(matching.size, applied)
            }
            releaseWakeLock(wakeLock)
        }
    }

    /**
     * The `t0=` / `totalMs=` tail of a screen-event summary.
     *
     * `t0` is the ACTION_SCREEN_OFF receipt in [SystemClock.elapsedRealtime];
     * `totalMs` runs from it to the end of the rule loop. Together with the
     * `sinceOffMs=` fields of `setBitmap-start` / `setBitmap-ok` this is the exact
     * timeline the self-check screen needs: how long after the pulse the write
     * began and how long it took. Empty for an unlock (no display-off `t0`).
     */
    private fun timelineSuffix(event: ScreenEvent, t0: Long, totalMs: Long): String =
        if (event == ScreenEvent.SCREEN_OFF && t0 > 0L) " t0=$t0 totalMs=$totalMs" else ""

    /**
     * Explain the one screen-event outcome the engine cannot act on: the
     * persisted rule list is empty, so a pulse has nothing to switch.
     *
     * This is what a force-stop leaves behind — Android drops the app's alarms
     * and refuses to deliver its broadcasts by design until the app is opened
     * again — and it is also the first pulse after a reinstall. Written **once
     * per empty episode** so the self-check screen says why nothing happened,
     * without every later pulse pushing the explanation out of the ring buffer.
     */
    private fun noteMissingRules(event: ScreenEvent) {
        if (!noPersistedRulesLogged.compareAndSet(false, true)) return
        note(
            "event=${event.trigger} source=${event.source} result=skipped " +
                "detail=no persisted rules: the persisted rule list is empty, so this screen " +
                "pulse has nothing to switch (Android blocks broadcasts to a force-stopped app " +
                "until it is opened again); open the app once to restore the rules"
        )
    }

    /**
     * The self-check line of ACTION_USER_PRESENT: `event=user-present rules=<n>
     * applied=<m>`.
     *
     * Written for **every** unlock outcome — including an empty / unreadable
     * rule set, a rule set with no `unlock` rule and a duplicate delivery —
     * because that is what makes "the unlock trigger never fires" diagnosable
     * from the transcript alone:
     *
     *  - the line is missing → the USER_PRESENT broadcast never reached
     *    [ScreenOnReceiver] (force-stop, or the manifest receiver was disabled /
     *    removed by a merge),
     *  - `rules=0` → the broadcast arrived but no `unlock` rule is persisted, so
     *    `syncRules` never carried it (the rules are event driven and must be
     *    persisted like any other rule),
     *  - `rules>0 applied=0` → a rule was persisted and matched but the write
     *    failed; the surrounding `rule=…` lines name the stage,
     *  - `applied>0` → an unlock really changed the wallpaper.
     *
     * [detail] only annotates the skip reasons; the counts stay in the fixed
     * `rules=` / `applied=` fields the screen matches.
     */
    private fun noteUserPresent(rules: Int, applied: Int, detail: String? = null) {
        val suffix = if (detail.isNullOrBlank()) "" else " detail=$detail"
        note("event=user-present rules=$rules applied=$applied$suffix")
    }

    // ------------------------------------------------------------- shared apply

    /** What one wallpaper write produced; [pick] is committed only on success. */
    private class WallpaperWrite(
        val ok: Boolean,
        val wallpaperId: String?,
        val pick: RuleScheduler.RotationPick?,
        val error: String?,
        /**
         * The length of the ordered list the pick belongs to, or 0 when the write
         * never planned one. It lets the commit clamp the cursor into the list it
         * actually applied, so a cursor can never be persisted at `size`.
         */
        val size: Int = 0
    )

    /**
     * The result of one decode: the bitmap, or the reason there is none.
     *
     * The reason is what the attempt log reports, so a skipped image says *why*
     * it was skipped instead of a bare "decode failed".
     */
    private class DecodeOutcome(val bitmap: Bitmap?, val error: String? = null)

    /**
     * The measured work of one occurrence, summed over every image it tried:
     * decode millis, frame millis and `setBitmap` millis.
     *
     * [wrote] and [cacheHit] are what turn the numbers into a diagnosis: a write
     * that never happened (`cache=none`), a cold switch that decoded
     * (`cache=miss`) and the prefetched, warm one this path aims for
     * (`cache=hit`, decode 0 ms). [screenOffAt] is the ACTION_SCREEN_OFF receipt
     * (`t0`, 0 for every non-screen source): the `setBitmap` lines subtract it to
     * report the real delay between the pulse and the write.
     */
    private class ApplyTiming {
        var decodeMs = 0L
        var frameMs = 0L
        var setBitmapMs = 0L
        var wrote = false
        var cacheHit = false
        var screenOffAt = 0L

        /**
         * Set when the image of this attempt was already on the wallpaper
         * ([duplicateImageAgeMs]) and the write was skipped: the rotation still
         * advances, but nothing was handed to the wallpaper service, so the
         * `apply-done` line says `duplicate=image` instead of pretending a write.
         */
        var duplicateImage = false
    }

    /**
     * One rule a screen-off pulse applied, plus what its prefetch needs: the
     * config snapshot, the ordered image ids, the rotation mode and the pick of
     * the **next** image. Built only after the write succeeded, because the pick
     * is planned from the cursor that write committed.
     */
    private class ScreenPrefetch(
        val ruleId: String,
        val config: JSONObject,
        val ids: List<String>,
        val mode: String,
        val screen: String,
        val pick: RuleScheduler.RotationPick
    )

    /**
     * The plan key of [ruleId] on [screen].
     *
     * The rotation is per rule *and* surface ([RuleScheduler.screenScope]), so the
     * prefetched picks are kept per surface too: a rule retargeted from `both` to
     * `lock` must not continue the plan of the other scope.
     */
    private fun planKey(ruleId: String, screen: String): String = "$ruleId@$screen"

    /**
     * The pick the next screen-off apply of [ruleId] has to use.
     *
     * When the previous pulse prefetched an image, its pick is the head of the
     * rule's plan ([screenPlans]) and its bitmap is already in [screenBitmaps];
     * using that pick is what turns the switch into a single `setBitmap`. The plan
     * is verified against the persisted cursor for the deterministic modes
     * (`sequence` / `shuffle`), so an edited image list or a write from another
     * path cannot make it apply a stale image. `random` accepts the plan as is:
     * it *is* the roll the prefetch used, and a fresh [RuleScheduler.peekIndex]
     * would propose a different image and throw the prepared bitmap away.
     */
    private fun screenPickFor(
        context: Context,
        ruleId: String,
        ids: List<String>,
        mode: String,
        screen: String
    ): RuleScheduler.RotationPick? {
        val planned = takePlannedPick(planKey(ruleId, screen), ids.size)
            ?: return RuleScheduler.peekIndex(context, ruleId, ids.size, mode, screen)
        if (mode == "random") return planned
        val peeked = RuleScheduler.peekIndex(context, ruleId, ids.size, mode, screen)
            ?: return planned
        val same = peeked.index == planned.index &&
            (mode != "shuffle" || peeked.bag == planned.bag)
        return if (same) planned else peeked
    }

    /** The head of [key]'s plan, or null when there is none (or it is stale). */
    private fun takePlannedPick(key: String, size: Int): RuleScheduler.RotationPick? {
        synchronized(screenPlanLock) {
            val picks = screenPlans[key] ?: return null
            if (picks.isEmpty()) {
                screenPlans.remove(key)
                return null
            }
            val head = picks.removeAt(0)
            if (picks.isEmpty()) screenPlans.remove(key)
            return if (head.index in 0 until size) head else null
        }
    }

    /** Make [head] the only planned pick of [key]. */
    private fun resetScreenPlan(key: String, head: RuleScheduler.RotationPick) {
        synchronized(screenPlanLock) {
            screenPlans[key] = mutableListOf(head)
        }
    }

    /** Drop [key]'s plan: the persisted cursor no longer matches it. */
    private fun clearScreenPlan(key: String) {
        synchronized(screenPlanLock) {
            screenPlans.remove(key)
        }
    }

    /**
     * Plan the image the **next** screen-off switch of [ruleId] will apply and
     * return the prefetch that warms its bitmap.
     *
     * Called from every successful screen apply (the broadcast in
     * [applyForScreenEvent], the catch-up in [applyScreenOffCatchup] and the
     * recovery in [applyScreenOnFastpath]) *after* the write, so the pick is
     * planned from the cursor that write just committed. The plan is what makes
     * the prefetched bitmap usable in `random` / `shuffle` mode too, where a
     * second [RuleScheduler.peekIndex] would propose a different image.
     *
     * Returns null (and drops a stale plan) when the rotation has no next image.
     */
    private fun planNextScreenSwitch(
        context: Context,
        ruleId: String,
        config: JSONObject
    ): ScreenPrefetch? {
        val ids = readIds(config)
        val mode = config.optString("mode", "sequence")
        val screen = RuleScheduler.screenScope(config)
        val next = RuleScheduler.peekIndex(context, ruleId, ids.size, mode, screen)
        if (next == null) {
            clearScreenPlan(planKey(ruleId, screen))
            return null
        }
        resetScreenPlan(planKey(ruleId, screen), next)
        return ScreenPrefetch(ruleId, config, ids, mode, screen, next)
    }

    /**
     * Pre-decode and pre-scale the image the **following** screen-off switch
     * will need, after the current pulse already wrote its wallpaper.
     *
     * The order matters and is the whole point of this path: the apply of the
     * current pulse ran first, so the wallpaper is already on the surface before
     * the display comes back; the decode of the next image happens afterwards and
     * can therefore never delay it. [prefetchScreenBitmap] puts the finished
     * bitmap into [screenBitmaps] and the plan ([screenPlans]) remembers its pick,
     * so the next pulse is one `setBitmap` with zero decode.
     *
     * Exactly one image is prepared ([SCREEN_PREFETCH_DEPTH]), which together
     * with the image just written is the whole [SCREEN_CACHE_CAPACITY] of two;
     * nothing is decoded that the cache would immediately evict.
     *
     * [pulseSeq] names the pulse this prefetch belongs to. A new ACTION_SCREEN_OFF
     * increments [screenOffPulseSeq] before it is queued, and the loop stops
     * preparing as soon as that happened: the next pulse's apply is already
     * waiting on this single thread, and a stale decode must not add seconds of
     * latency to it.
     */
    private fun prefetchScreenBitmaps(
        context: Context,
        jobs: List<ScreenPrefetch>,
        pulseSeq: Long
    ) {
        for (job in jobs) {
            if (!isCurrentScreenPulse(pulseSeq)) {
                note(
                    "event=screen step=prefetch-abort depth=$SCREEN_PREFETCH_DEPTH " +
                        "detail=new-screen-off-pulse"
                )
                return
            }
            prefetchScreenBitmap(context, job, job.pick, depth = SCREEN_PREFETCH_DEPTH)
        }
    }

    /**
     * Whether [pulseSeq] is still the newest accepted ACTION_SCREEN_OFF pulse.
     * `0` means the caller does not participate in the screen-off sequence (e.g.
     * an unlock event), so it is always current.
     */
    private fun isCurrentScreenPulse(pulseSeq: Long): Boolean =
        pulseSeq <= 0L || screenOffPulseSeq.get() == pulseSeq

    /**
     * Decode and pre-scale one image of [job]'s rule into [screenBitmaps], so the
     * screen-off apply that picks it needs no decode at all.
     *
     * A prefetch is an optimisation only: a hit costs nothing, and one that
     * cannot decode is not an error of its own — the cache simply stays cold and
     * the apply reports the real reason when its turn comes. The per-image wake
     * lock is taken here as well, so the decode is covered even after the pulse's
     * own (8 s) event lock expired. [depth] is 1 for the next image; it only shows
     * up in the log.
     */
    private fun prefetchScreenBitmap(
        context: Context,
        job: ScreenPrefetch,
        pick: RuleScheduler.RotationPick,
        depth: Int
    ) {
        val ruleId = job.ruleId
        try {
            if (pick.index !in job.ids.indices) return
            val wallpaperId = job.ids[pick.index]
            val config = job.config
            val size = exactWallpaperSize(context)
            val framing = readFraming(config, wallpaperId)
            val density = context.resources.displayMetrics.density.toDouble()
            val offsetX = framing.offsetX * density
            val offsetY = framing.offsetY * density

            if (screenBitmaps.get(wallpaperId, size, framing.scale, offsetX, offsetY) != null) {
                note(
                    "rule=$ruleId step=prefetched image=$wallpaperId depth=$depth " +
                        "size=${size.width}x${size.height} decode=0ms frame=0ms cache=hit"
                )
                return
            }

            val source = readSource(config, wallpaperId)
            if (source.isEmpty()) {
                note(
                    "rule=$ruleId step=prefetch-failed image=$wallpaperId depth=$depth " +
                        "reason=no-uri"
                )
                return
            }

            val wakeLock = acquireWakeLock(
                context,
                DECODE_WAKE_LOCK_TIMEOUT_MS,
                DECODE_WAKE_LOCK_TAG
            )
            try {
                val decodeStart = SystemClock.elapsedRealtime()
                val decoded = decodeBitmap(context, source, size)
                val decodeMs = SystemClock.elapsedRealtime() - decodeStart
                val bitmap = decoded.bitmap
                if (bitmap == null) {
                    note(
                        "rule=$ruleId step=prefetch-failed image=$wallpaperId depth=$depth " +
                            "decode=${decodeMs}ms " +
                            "reason=${(decoded.error ?: "decode failed").take(DETAIL_MAX)}"
                    )
                    return
                }
                try {
                    val frameStart = SystemClock.elapsedRealtime()
                    val framed = frame(
                        bitmap,
                        size.width,
                        size.height,
                        framing.scale,
                        offsetX,
                        offsetY
                    )
                    val frameMs = SystemClock.elapsedRealtime() - frameStart
                    screenBitmaps.put(wallpaperId, size, framing.scale, offsetX, offsetY, framed)
                    note(
                        "rule=$ruleId step=prefetched image=$wallpaperId depth=$depth " +
                            "size=${framed.width}x${framed.height} decode=${decodeMs}ms " +
                            "frame=${frameMs}ms cache=miss"
                    )
                } catch (error: Throwable) {
                    note(
                        "rule=$ruleId step=prefetch-failed image=$wallpaperId depth=$depth " +
                            "reason=${describe(error).take(DETAIL_MAX)}"
                    )
                } finally {
                    // The framed copy owns the pixels that go to the cache; the
                    // decoded source is done once it was drawn.
                    recycleQuietly(bitmap)
                }
            } finally {
                releaseWakeLock(wakeLock)
            }
        } catch (error: Throwable) {
            // A prefetch is an optimisation only: the apply still runs and reports
            // the real failure through its own line.
            Log.e(TAG, "rule $ruleId could not prefetch its screen bitmap", error)
        }
    }

    /**
     * Pick the rule's next image (without moving the cursor), frame it like the
     * preview and write it.
     *
     * One image is not a guarantee any more: when its decode or its `setBitmap`
     * fails, the **next** image of the ordered list is tried, up to
     * [MAX_IMAGE_ATTEMPTS] images in total ([writeOneImage] logs the image id,
     * the attempt index and the failure reason of every one of them). Only the
     * image that actually applied moves the rotation cursor, so a pick the
     * provider stopped serving is skipped for this turn instead of stalling the
     * rule on the same broken image forever.
     *
     * Never throws: every failure comes back as `ok = false` with the reasons, so
     * the caller can record it and keep the schedule alive.
     *
     * [plannedPick] is used when the screen plan already proposed the image;
     * [preferCached] lets the screen sources reuse an exactly-sized finished
     * bitmap instead of decoding it again, and [timing] collects the measured work
     * of every image it tried for the occurrence's `apply-done` line.
     */
    private fun writeNextWallpaper(
        context: Context,
        ruleId: String,
        config: JSONObject,
        timing: ApplyTiming,
        plannedPick: RuleScheduler.RotationPick? = null,
        preferCached: Boolean = false
    ): WallpaperWrite {
        val ids = readIds(config)
        if (ids.isEmpty()) return failedWrite("rule has no wallpaper ids")

        val mode = config.optString("mode", "sequence")
        val screen = RuleScheduler.screenScope(config)
        // The screen plan already proposed the pick; reusing it is what makes its
        // prefetched bitmap usable in `random` mode, where a second peek would roll
        // a different image. Every other path plans the pick here as before.
        // A planned pick outside the list (the ids shrank since it was planned) is
        // discarded and re-planned instead of failing the write.
        val planned = plannedPick?.takeIf { it.index in ids.indices }
        val proposed = planned
            ?: RuleScheduler.peekIndex(context, ruleId, ids.size, mode, screen)
            ?: RuleScheduler.RotationPick(0, null)
        // The cursor is *always* an index of the list. A stale one — the legacy
        // `size` "ended" marker, a hand-edited store, a list that shrank between
        // plan and apply — restarts at the first image instead of failing this
        // occurrence: the rotation wraps, it never ends.
        val startIndex = if (proposed.index in ids.indices) {
            proposed.index
        } else {
            RuleScheduler.sequenceIndexAfter(proposed.index, ids.size)
        }
        val pick = RuleScheduler.RotationPick(startIndex, proposed.bag)

        // "The next image in the ordered list": start at the planned pick and
        // walk forward, wrapping once. The cap keeps a rule with a broken folder
        // from spending the whole pulse on it.
        val attempts = minOf(MAX_IMAGE_ATTEMPTS, ids.size)
        val failures = ArrayList<String>(attempts)
        for (offset in 0 until attempts) {
            val index = (pick.index + offset) % ids.size
            val wallpaperId = ids[index]
            val attempt = "${offset + 1}/$attempts"
            val failure = try {
                writeOneImage(
                    context,
                    ruleId,
                    config,
                    wallpaperId,
                    attempt,
                    preferCached,
                    timing
                )
            } catch (error: Throwable) {
                // A decoder that throws (OOM is an Error, not an Exception) must
                // not take the whole occurrence down: the next image gets its
                // turn, and the reason is still logged against this image.
                val reason = describe(error)
                note(
                    "rule=$ruleId step=image-failed image=$wallpaperId " +
                        "attempt=$attempt reason=${reason.take(DETAIL_MAX)}"
                )
                reason
            }

            if (failure == null) {
                return WallpaperWrite(
                    ok = true,
                    wallpaperId = wallpaperId,
                    pick = appliedPick(pick, index, ids.size),
                    error = null,
                    size = ids.size
                )
            }
            failures.add("$wallpaperId: ${failure.take(DETAIL_MAX / 4)}")
        }

        val detail = failures.joinToString(" | ").take(DETAIL_MAX)
        note("rule=$ruleId step=images-exhausted attempts=$attempts detail=$detail")
        return failedWrite("all $attempts image(s) failed: $detail")
    }

    /**
     * Decode, frame and write **one** image of the rule.
     *
     * Returns null when the wallpaper was written, otherwise the failure reason;
     * every stage logs one line carrying the image id, the attempt index, and its
     * own elapsed time (`decodeMs=` / `frameMs=` / `setBitmapMs=`), and the final
     * `setBitmap-ok` line also carries `totalMs=` — the whole image work, which is
     * the number the "the switch must be invisible" target is about.
     *
     * [preferCached] is set for the screen sources: their prefetch (or the
     * previous screen apply of the same image) may already hold the finished,
     * exactly screen-sized bitmap in [screenBitmaps], and then only `setBitmap`
     * is left. A miss decodes as before and keeps the finished bitmap for the
     * next appearance of that image. [timing] collects the decode / frame /
     * `setBitmap` millis of this image.
     *
     * The per-attempt `PARTIAL_WAKE_LOCK` is taken **before the cache lookup**, so
     * it covers a cached `setBitmap` exactly like a decode: writing a wallpaper
     * does not need the display to be on, and the write must not lose the CPU
     * because the device suspended right after the screen went off. The lock is
     * released in a `finally`.
     *
     * A **duplicate apply of the same image** ([duplicateImageAgeMs]) is the one
     * early success: the image already on the wallpaper is not written again (no
     * decode, no `setBitmap`), but the attempt still succeeds so the rotation
     * advances and the next pulse applies the following image. Skipping the
     * rotation instead is what made a fast lock / unlock show no change.
     */
    private fun writeOneImage(
        context: Context,
        ruleId: String,
        config: JSONObject,
        wallpaperId: String,
        attempt: String,
        preferCached: Boolean,
        timing: ApplyTiming
    ): String? {
        if (preferCached) {
            // A screen source on the heel of the write that put this very image
            // on the wallpaper: the pixels are already there. This is the only
            // thing the 250 ms window collapses — the rotation keeps going.
            val duplicateAge = duplicateImageAgeMs(ruleId, wallpaperId)
            if (duplicateAge >= 0L) {
                timing.duplicateImage = true
                note(
                    "rule=$ruleId step=image-duplicate-skip image=$wallpaperId attempt=$attempt " +
                        "sinceAppliedMs=$duplicateAge detail=same-image-already-on-wallpaper"
                )
                return null
            }
        }

        val source = readSource(config, wallpaperId)
        if (source.isEmpty()) {
            note("rule=$ruleId step=image-failed image=$wallpaperId attempt=$attempt reason=no-uri")
            return "no uri for the image"
        }

        // One snapshot of the exact wallpaper surface for both the decode target
        // and the frame, so the two cannot disagree after a rotation.
        val size = exactWallpaperSize(context)
        val framing = readFraming(config, wallpaperId)
        val density = context.resources.displayMetrics.density.toDouble()
        val offsetX = framing.offsetX * density
        val offsetY = framing.offsetY * density

        val wakeLock = acquireWakeLock(context, DECODE_WAKE_LOCK_TIMEOUT_MS, DECODE_WAKE_LOCK_TAG)
        try {
            // Repeated image: the decode + exact-size frame already happened (the
            // prefetch of the previous pulse, or the previous screen apply of
            // this image). The prefetched bitmap is handed to `setBitmap`
            // directly — no copy, no re-frame — which is what makes a warm
            // screen-off switch a single wallpaper write.
            if (preferCached) {
                val cached = screenBitmaps.get(wallpaperId, size, framing.scale, offsetX, offsetY)
                if (cached != null) {
                    note(
                        "rule=$ruleId step=decode-ok image=$wallpaperId attempt=$attempt " +
                            "size=${cached.width}x${cached.height} decodeMs=0 cache=hit"
                    )
                    return writeFramedBitmap(
                        context,
                        ruleId,
                        config,
                        wallpaperId,
                        attempt,
                        cached,
                        size,
                        timing,
                        fromCache = true,
                        frameMs = 0L,
                        decodeMs = 0L
                    )
                }
            }

            note(
                "rule=$ruleId step=decode-start image=$wallpaperId attempt=$attempt " +
                    "uri=${source.take(120)}"
            )
            val decodeStart = SystemClock.elapsedRealtime()
            val decoded = decodeBitmap(context, source, size)
            val decodeMs = SystemClock.elapsedRealtime() - decodeStart
            timing.decodeMs += decodeMs
            val bitmap = decoded.bitmap
            if (bitmap == null) {
                val reason = decoded.error ?: "decode failed"
                note(
                    "rule=$ruleId step=decode-failed image=$wallpaperId attempt=$attempt " +
                        "decodeMs=$decodeMs reason=${reason.take(DETAIL_MAX)}"
                )
                return "decode failed: ${reason.take(120)}"
            }
            note(
                "rule=$ruleId step=decode-ok image=$wallpaperId attempt=$attempt " +
                    "size=${bitmap.width}x${bitmap.height} decodeMs=$decodeMs"
            )
            try {
                return writeDecodedBitmap(
                    context,
                    ruleId,
                    config,
                    wallpaperId,
                    attempt,
                    bitmap,
                    size,
                    framing.scale,
                    offsetX,
                    offsetY,
                    preferCached,
                    decodeMs,
                    timing
                )
            } finally {
                // The source bitmap is not needed once it was drawn: the framed
                // copy owns the pixels that go to the wallpaper service.
                recycleQuietly(bitmap)
            }
        } finally {
            releaseWakeLock(wakeLock)
        }
    }

    /**
     * How long ago the image that is on the wallpaper right now was written, or
     * `-1` when [wallpaperId] is not that image.
     *
     * "Already on the wallpaper" is deliberately narrow: the same **rule** wrote
     * the same **id** through this process within [SCREEN_OFF_RAPID_CYCLE_MS]. A
     * different rule writing the same id may use another framing or target, so
     * that is a real write and not a duplicate; a write older than the window is
     * a new occurrence the user is entitled to see.
     *
     * This is the only thing the window collapses — the rotation is not skipped.
     * [writeOneImage] treats a hit as a successful attempt, so the cursor and the
     * slot still advance and the next pulse applies the following image.
     */
    private fun duplicateImageAgeMs(ruleId: String, wallpaperId: String): Long {
        if (wallpaperId.isEmpty()) return -1L
        if (ruleId.isEmpty() || ruleId != lastAppliedRuleId) return -1L
        if (wallpaperId != lastAppliedId) return -1L
        val written = lastAppliedAt
        if (written <= 0L) return -1L
        val age = SystemClock.elapsedRealtime() - written
        return if (age in 0L..SCREEN_OFF_RAPID_CYCLE_MS) age else -1L
    }

    /**
     * Frame [bitmap] exactly like the preview showed it and write it.
     *
     * For a screen source ([preferCached]) the framed copy is put into
     * [screenBitmaps] and ownership moves there, so a repeated image skips the
     * decode next time and the bitmap must not be recycled after the write. For
     * every other source the framed copy is recycled after the `setBitmap`; the
     * caller owns the source bitmap either way. [timing] receives the frame and
     * `setBitmap` millis of this image.
     */
    private fun writeDecodedBitmap(
        context: Context,
        ruleId: String,
        config: JSONObject,
        wallpaperId: String,
        attempt: String,
        bitmap: Bitmap,
        size: WallpaperSize,
        scale: Double,
        offsetX: Double,
        offsetY: Double,
        preferCached: Boolean,
        decodeMs: Long,
        timing: ApplyTiming
    ): String? {
        val frameStart = SystemClock.elapsedRealtime()
        val framed = try {
            frame(
                bitmap,
                size.width,
                size.height,
                scale,
                offsetX,
                offsetY
            )
        } catch (error: Throwable) {
            val reason = describe(error)
            note(
                "rule=$ruleId step=frame-failed image=$wallpaperId attempt=$attempt " +
                    "frameMs=${SystemClock.elapsedRealtime() - frameStart} " +
                    "reason=${reason.take(DETAIL_MAX)}"
            )
            return "could not frame the image: ${reason.take(120)}"
        }
        val frameMs = SystemClock.elapsedRealtime() - frameStart
        timing.frameMs += frameMs

        // The framed bitmap is exactly screen-sized and may be reused as-is: keep
        // it for the next appearance of this image. Ownership moves into the
        // cache, so the write below must not recycle it.
        if (preferCached) {
            screenBitmaps.put(wallpaperId, size, scale, offsetX, offsetY, framed)
        }

        return writeFramedBitmap(
            context,
            ruleId,
            config,
            wallpaperId,
            attempt,
            framed,
            size,
            timing,
            // Ownership moved into the cache above, but this write still paid for
            // the decode + frame: report it as a miss, not as a prefetch hit.
            fromCache = preferCached,
            frameMs = frameMs,
            decodeMs = decodeMs,
            cacheHit = false
        )
    }

    /**
     * Hand a finished, exactly screen-sized bitmap to the wallpaper service and
     * log its `setBitmap` latency.
     *
     * The wallpaper surface is the whole display, never just the window the app
     * would draw in: `hintExactWallpaper` declares the bitmap's size and disables
     * parallax first, so the OEM launcher has nothing to re-crop or zoom on the
     * lock screen.
     *
     * [fromCache] means the bitmap belongs to [screenBitmaps] and must survive
     * this call; a freshly framed copy is recycled in the `finally`. [cacheHit] is
     * the diagnostic truth — a cold decode of a screen image also hands its framed
     * copy to the cache for the *next* write, but this write did not come from the
     * prefetch. [timing] records the `setBitmap` millis and [cacheHit].
     *
     * [decodeMs] / [frameMs] are the work that produced [framed] (0 / 0 for a
     * prefetched bitmap): the `setBitmap-ok` line reports their sum with the
     * `setBitmap` time as `totalMs=`, so a warm switch (one `setBitmap`) and a cold
     * one are both readable as one number.
     *
     * For a screen-off apply, [ApplyTiming.screenOffAt] is `t0`: `setBitmap-start`
     * and `setBitmap-ok` carry `start=` / `end=` (elapsed realtime) plus
     * `sinceOffMs=` / `sinceOffStartMs=` / `sinceOffEndMs=`, which is the exact
     * delay the self-check screen reports. An image whose decode + frame +
     * `setBitmap` exceeds [SLOW_APPLY_WARN_MS] also logs a warning with the image
     * id and the bitmap size.
     */
    private fun writeFramedBitmap(
        context: Context,
        ruleId: String,
        config: JSONObject,
        wallpaperId: String,
        attempt: String,
        framed: Bitmap,
        size: WallpaperSize,
        timing: ApplyTiming,
        fromCache: Boolean,
        frameMs: Long = 0L,
        decodeMs: Long = 0L,
        cacheHit: Boolean = fromCache
    ): String? {
        return try {
            val target = config.optString("target", "both")
            val manager = WallpaperManager.getInstance(context)
            // Declare the bitmap's exact size and disable parallax before the
            // write; a "both" target is one call carrying both flags.
            hintExactWallpaper(manager, size)
            val t0 = timing.screenOffAt
            val setStart = SystemClock.elapsedRealtime()
            note(
                "rule=$ruleId step=setBitmap-start image=$wallpaperId attempt=$attempt " +
                    "target=$target size=${framed.width}x${framed.height} " +
                    "cache=${if (cacheHit) "hit" else "miss"}" +
                    (if (frameMs > 0L) " frameMs=$frameMs" else "") +
                    (if (decodeMs > 0L) " decodeMs=$decodeMs" else "") +
                    (if (t0 > 0L) " t0=$t0 start=$setStart sinceOffMs=${setStart - t0}" else "")
            )
            try {
                // The cached bitmap is handed over as-is: no copy, no re-frame, so
                // a warm screen-off switch is exactly this one call. It does not
                // need the display to be on — the caller holds the wake lock.
                manager.setBitmap(framed, null, true, wallpaperFlags(target))
            } catch (error: Throwable) {
                val reason = describe(error)
                val setMs = SystemClock.elapsedRealtime() - setStart
                timing.setBitmapMs += setMs
                note(
                    "rule=$ruleId step=setBitmap-failed image=$wallpaperId attempt=$attempt " +
                        "setBitmapMs=$setMs reason=${reason.take(DETAIL_MAX)}"
                )
                return "setBitmap failed: ${reason.take(120)}"
            }
            val setEnd = SystemClock.elapsedRealtime()
            val setMs = setEnd - setStart
            timing.setBitmapMs += setMs
            timing.cacheHit = cacheHit
            timing.wrote = true
            val workMs = decodeMs + frameMs + setMs
            note(
                "rule=$ruleId step=setBitmap-ok image=$wallpaperId attempt=$attempt " +
                    "target=$target cache=${if (cacheHit) "hit" else "miss"} " +
                    "setBitmapMs=$setMs totalMs=$workMs" +
                    (if (t0 > 0L) {
                        " t0=$t0 start=$setStart end=$setEnd " +
                            "sinceOffStartMs=${setStart - t0} sinceOffEndMs=${setEnd - t0}"
                    } else {
                        ""
                    })
            )
            if (workMs > SLOW_APPLY_WARN_MS) {
                // A switch slower than two seconds is visible to the user. Name the
                // exact image and bitmap size so the self-check (and a bug report)
                // says what was too slow instead of only that a switch "missed".
                Log.w(
                    TAG,
                    "slow wallpaper apply rule=$ruleId image=$wallpaperId " +
                        "size=${framed.width}x${framed.height} setBitmapMs=$setMs " +
                        "totalMs=$workMs threshold=${SLOW_APPLY_WARN_MS}ms"
                )
                note(
                    "rule=$ruleId step=apply-slow image=$wallpaperId " +
                        "size=${framed.width}x${framed.height} setBitmapMs=$setMs " +
                        "totalMs=$workMs threshold=${SLOW_APPLY_WARN_MS}ms"
                )
            }
            null
        } finally {
            if (!fromCache) recycleQuietly(framed)
        }
    }

    /**
     * The pick to persist after the image at [appliedIndex] was written.
     *
     * [RuleScheduler.peekIndex] proposed `pick.index`; when that image failed and
     * a later one of the ordered list applied, the cursor has to land on the
     * image that actually went to the wallpaper service — otherwise the next
     * turn would start at the broken image again and the rotation would stall.
     *
     * For `shuffle` the persisted bag drops the index that applied, so a
     * fallback does not deal the same image twice in one round. The indices that
     * were skipped stay in the bag: they were not applied, so they are still
     * owed a turn.
     */
    private fun appliedPick(
        pick: RuleScheduler.RotationPick,
        appliedIndex: Int,
        size: Int
    ): RuleScheduler.RotationPick {
        if (appliedIndex == pick.index) return pick
        val bag = pick.bag
            ?.split(',')
            ?.mapNotNull { entry -> entry.trim().toIntOrNull() }
            ?.filter { index -> index != appliedIndex && index in 0 until size }
            ?.joinToString(",")
        return RuleScheduler.RotationPick(appliedIndex, bag)
    }

    private fun failedWrite(error: String): WallpaperWrite =
        WallpaperWrite(false, null, null, error)

    private fun readIds(config: JSONObject): List<String> {
        val array = config.optJSONArray("ids") ?: JSONArray()
        val ids = ArrayList<String>(array.length())
        for (index in 0 until array.length()) {
            val id = array.optString(index, "")
            if (id.isNotEmpty()) ids.add(id)
        }
        return ids
    }

    /** Prefer the id -> uri map; fall back to treating the id as a path/uri. */
    private fun readSource(config: JSONObject, wallpaperId: String): String {
        val uris = config.optJSONObject("uris")
        val mapped = uris?.optString(wallpaperId, "") ?: ""
        return if (mapped.isNotEmpty()) mapped else wallpaperId
    }

    private data class Framing(val scale: Double, val offsetX: Double, val offsetY: Double)

    /** The framing saved for this exact wallpaper, falling back to the rule default. */
    private fun readFraming(config: JSONObject, wallpaperId: String): Framing {
        val perWallpaper = config.optJSONObject("framings")?.optJSONObject(wallpaperId)
        val stored = perWallpaper ?: config.optJSONObject("framing")
        return Framing(
            scale = stored?.optDouble("scale", 1.0) ?: 1.0,
            offsetX = stored?.optDouble("x", 0.0) ?: 0.0,
            offsetY = stored?.optDouble("y", 0.0) ?: 0.0
        )
    }

    /**
     * Decode [source] into a bitmap that covers the display, **sampling it down
     * instead of allocating the full image**.
     *
     * A 2700x4800 PNG is ~50 MB as `ARGB_8888`; decoding it whole is what made
     * the screen-off write fail intermittently (and it is an OOM, which is an
     * `Error`, so the old `catch (Exception)` did not even see it). The bounds
     * are read first (`inJustDecodeBounds` allocates no pixels), the largest
     * power-of-two `inSampleSize` whose result still covers the screen is
     * computed, and the image is decoded a second time with it — so the bitmap
     * handed to [frame] is the smallest one that needs no upscale.
     *
     * content:// (image picker), file:// / plain paths (the app's imports) and
     * the drawable resource ids React Native uses for bundled `require()`d
     * images. In a debug build `Image.resolveAssetSource` returns a Metro
     * `http://` URL for those bundled images, so a short best-effort fetch keeps
     * demo rules testable; release builds use the drawable id instead.
     *
     * Returns the bitmap or the reason there is none; never throws.
     *
     * [target] is the size the wallpaper has to fill — sampling below it would
     * only be upscaled again by [frame]. The caller passes the same snapshot it
     * uses for the frame, so the two cannot disagree after a rotation.
     */
    private fun decodeBitmap(
        context: Context,
        source: String,
        target: WallpaperSize
    ): DecodeOutcome {
        val trimmed = source.trim()
        if (trimmed.isEmpty()) return DecodeOutcome(null, "empty uri")

        return try {
            val bitmap = when {
                trimmed.startsWith("content://") ||
                    trimmed.startsWith("android.resource://") ->
                    decodeContentUri(context, Uri.parse(trimmed), trimmed, target)

                trimmed.startsWith("file://") -> decodeFileUri(context, trimmed, target)

                trimmed.startsWith("asset:") || trimmed.startsWith("assets/") ->
                    decodeAsset(context, trimmed, target)

                trimmed.startsWith("http://") || trimmed.startsWith("https://") ->
                    decodeRemote(trimmed, target)

                trimmed.startsWith("data:") -> decodeDataUri(trimmed, target)

                else -> decodePathOrResource(context, trimmed, target)
            }
            if (bitmap == null) {
                DecodeOutcome(null, "unsupported or unreadable image")
            } else {
                DecodeOutcome(bitmap, null)
            }
        } catch (error: Throwable) {
            // Throwable, not Exception: an out-of-memory is an Error and must
            // still come back as a skippable image instead of killing the worker.
            Log.e(TAG, "could not decode wallpaper ${trimmed.take(120)}", error)
            DecodeOutcome(null, describe(error))
        }
    }

    /**
     * Two-pass decode at the largest `inSampleSize` that still covers [target].
     *
     * [decode] must be able to produce a **fresh** decode for the
     * [BitmapFactory.Options] it is given (re-opening the stream or re-reading
     * the same bytes), because it is called twice: once with `inJustDecodeBounds`
     * and once with the computed sample size. A bitmap the bounds pass produced
     * anyway (a decoder that ignores the flag) is recycled before the real
     * decode, so no intermediate bitmap stays on the heap.
     */
    private fun decodeSampled(
        label: String,
        target: WallpaperSize,
        decode: (BitmapFactory.Options) -> Bitmap?
    ): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        recycleQuietly(decode(bounds))
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

        val options = BitmapFactory.Options().apply {
            inSampleSize = sampleSizeFor(bounds.outWidth, bounds.outHeight, target)
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        val bitmap = decode(options)
        if (bitmap == null) {
            Log.e(
                TAG,
                "decode returned no bitmap for ${label.take(120)} " +
                    "source=${bounds.outWidth}x${bounds.outHeight} sample=${options.inSampleSize}"
            )
        }
        return bitmap
    }

    /**
     * The largest power-of-two `inSampleSize` whose decoded image still covers
     * [target] in both dimensions.
     *
     * `inSampleSize` is a power of two by definition (a decoder rounds anything
     * else down), so the search is a doubling loop. It never exceeds 1 for an
     * image that is already smaller than the screen: [frame] upscales that one
     * instead, which keeps the whole photo visible.
     */
    private fun sampleSizeFor(width: Int, height: Int, target: WallpaperSize): Int {
        val needWidth = target.width.coerceAtLeast(1)
        val needHeight = target.height.coerceAtLeast(1)
        var sample = 1
        while (sample < MAX_SAMPLE_SIZE &&
            width / (sample * 2) >= needWidth &&
            height / (sample * 2) >= needHeight
        ) {
            sample *= 2
        }
        return sample
    }

    /** Release [bitmap] if it is still alive; a failed recycle must never throw. */
    private fun recycleQuietly(bitmap: Bitmap?) {
        if (bitmap == null) return
        try {
            if (!bitmap.isRecycled) bitmap.recycle()
        } catch (error: Throwable) {
            Log.w(TAG, "could not recycle a bitmap", error)
        }
    }

    /** A `content://` (or `android.resource://`) image, decoded twice. */
    private fun decodeContentUri(
        context: Context,
        uri: Uri,
        label: String,
        target: WallpaperSize
    ): Bitmap? = decodeSampled(label, target) { options ->
        context.contentResolver.openInputStream(uri)?.use { stream ->
            BitmapFactory.decodeStream(stream, null, options)
        }
    }

    /**
     * Development fallback for Metro-served assets; short timeouts, never a hang.
     *
     * The body is buffered once: a second HTTP request for the bounds pass would
     * double the latency of the one path that already has a timeout. The bytes
     * are then sampled like any other image.
     */
    private fun decodeRemote(source: String, target: WallpaperSize): Bitmap? {
        val connection = (URL(source).openConnection() as HttpURLConnection).apply {
            connectTimeout = 3_000
            readTimeout = 5_000
            instanceFollowRedirects = true
            requestMethod = "GET"
        }
        return try {
            val bytes = connection.inputStream.use { stream -> readAllBytes(stream) }
            decodeSampled(source, target) { options ->
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
            }
        } finally {
            connection.disconnect()
        }
    }

    private fun decodeDataUri(source: String, target: WallpaperSize): Bitmap? {
        val payload = source.substringAfter(',', "")
        if (payload.isEmpty()) return null
        val bytes = Base64.decode(payload, Base64.DEFAULT)
        return decodeSampled("data-uri:${bytes.size}bytes", target) { options ->
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
        }
    }

    /** Read a stream fully, refusing a body above [MAX_REMOTE_BYTES]. */
    private fun readAllBytes(stream: InputStream): ByteArray {
        val output = ByteArrayOutputStream()
        val chunk = ByteArray(16 * 1024)
        var total = 0
        while (true) {
            val read = stream.read(chunk)
            if (read <= 0) break
            total += read
            if (total > MAX_REMOTE_BYTES) {
                throw IOException("image body exceeds $MAX_REMOTE_BYTES bytes")
            }
            output.write(chunk, 0, read)
        }
        return output.toByteArray()
    }

    private fun decodeFileUri(context: Context, source: String, target: WallpaperSize): Bitmap? {
        val uri = Uri.parse(source)
        val path = uri.path
        if (path != null) {
            if (path.startsWith(ASSET_PREFIX)) {
                return decodeAsset(context, path.removePrefix(ASSET_PREFIX), target)
            }
            val file = File(path)
            if (file.exists()) {
                return decodeSampled(path, target) { options ->
                    BitmapFactory.decodeFile(file.absolutePath, options)
                }
            }
        }
        return decodeContentUri(context, uri, source, target)
    }

    private fun decodeAsset(context: Context, source: String, target: WallpaperSize): Bitmap? {
        var path = source
            .removePrefix("asset://")
            .removePrefix("asset:/")
            .removePrefix("asset:")
            .removePrefix("/")
        if (path.startsWith("android_asset/")) path = path.removePrefix("android_asset/")

        val candidates = linkedSetOf(path)
        if (path.startsWith("assets/")) candidates.add(path.removePrefix("assets/"))

        var lastError: Throwable? = null
        for (candidate in candidates) {
            if (candidate.isEmpty()) continue
            try {
                // A fresh asset stream per pass: the bounds decode consumes one
                // as well.
                val bitmap = decodeSampled(candidate, target) { options ->
                    context.assets.open(candidate).use { stream ->
                        BitmapFactory.decodeStream(stream, null, options)
                    }
                }
                if (bitmap != null) return bitmap
            } catch (error: Exception) {
                lastError = error
                Log.e(TAG, "asset $candidate could not be opened", error)
            }
        }
        // Report why every candidate failed, so the attempt log has a reason.
        val failure = lastError
        if (failure != null) throw failure
        return null
    }

    private fun decodePathOrResource(
        context: Context,
        source: String,
        target: WallpaperSize
    ): Bitmap? {
        val file = File(source)
        if (file.exists()) {
            return decodeSampled(source, target) { options ->
                BitmapFactory.decodeFile(file.absolutePath, options)
            }
        }

        // Release builds resolve require()d images to their drawable resource id.
        // The raw resource is read instead of `decodeResource` so the bounds and
        // the decoded pixels carry the same size: `decodeResource` applies the
        // drawable's density scaling after the bounds pass, which would make the
        // computed sample size disagree with the bitmap it produces.
        val name = source.substringAfterLast('/').substringBeforeLast('.').trim()
        if (name.isNotEmpty()) {
            val identifier = context.resources.getIdentifier(name, "drawable", context.packageName)
            if (identifier != 0) {
                return decodeSampled(name, target) { options ->
                    context.resources.openRawResource(identifier).use { stream ->
                        BitmapFactory.decodeStream(stream, null, options)
                    }
                }
            }
        }

        Log.e(TAG, "wallpaper not found: ${source.take(160)}")
        return null
    }

    /**
     * `object-fit: cover`, then the preview's transform: the photo is scaled
     * about the frame centre and translated by the remembered offset. This is
     * exactly [WallpaperModule]'s maths, kept in sync so a rule applies what the
     * preview showed.
     *
     * The output is exactly `width × height` — the full display size from
     * [exactWallpaperSize], with no margin added — so the launcher has nothing
     * to crop or zoom on the lock screen.
     */
    private fun frame(
        source: Bitmap,
        width: Int,
        height: Int,
        scale: Double,
        offsetX: Double,
        offsetY: Double
    ): Bitmap {
        val screenWidth = width.coerceAtLeast(1)
        val screenHeight = height.coerceAtLeast(1)
        val safeScale = if (scale.isFinite()) max(1.0, scale).toFloat() else 1f
        val dx = if (offsetX.isFinite()) offsetX.toFloat() else 0f
        val dy = if (offsetY.isFinite()) offsetY.toFloat() else 0f

        val output = Bitmap.createBitmap(screenWidth, screenHeight, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(output)
        canvas.clipRect(0f, 0f, screenWidth.toFloat(), screenHeight.toFloat())

        val cover = max(
            screenWidth.toFloat() / source.width,
            screenHeight.toFloat() / source.height
        )
        val drawnWidth = source.width * cover
        val drawnHeight = source.height * cover

        canvas.save()
        canvas.translate(screenWidth / 2f + dx, screenHeight / 2f + dy)
        canvas.scale(safeScale, safeScale)
        canvas.drawBitmap(
            source,
            null,
            RectF(-drawnWidth / 2f, -drawnHeight / 2f, drawnWidth / 2f, drawnHeight / 2f),
            Paint(Paint.FILTER_BITMAP_FLAG)
        )
        canvas.restore()

        return output
    }

    // ------------------------------------------------------------------ helpers

    /**
     * The minimum gap between two applies of one rule.
     *
     * `interval` rules use their own interval with [INTERVAL_TOLERANCE] (no early
     * fire: `now - lastFireAt >= interval`). `daily` / `weekday` / `sunrise`
     * rules use [CLOCK_GATE_MS]: their day slot is already enforced by the alarm
     * plan, so only duplicate deliveries need stopping — gating them on 90% of
     * 24 h would skip the day after a deferred fire.
     *
     * Trigger kinds that have no clock gate return 0 here: `screen` / `unlock`
     * are latched by their broadcast pulse, and `battery` / `wifi` by the
     * persisted latch the service tick keeps. Their payload may still carry an
     * interval (an older build pushed 24 h for every event rule), so the trigger
     * — never the stored interval — decides.
     */
    private fun gateFor(config: JSONObject, intervalMs: Long): Long {
        if (intervalMs <= 0L) return 0L
        val tolerance = (intervalMs * INTERVAL_TOLERANCE).toLong()
        return when (triggerOf(config) ?: "") {
            "interval" -> tolerance
            "daily", "weekday", "sunrise" -> minOf(tolerance, CLOCK_GATE_MS)
            else -> 0L
        }
    }

    /**
     * The idempotency key of one attempt — one slot per occurrence.
     *
     *  - `interval` → the minute bucket of the occurrence. The stored occurrence
     *    is used when there is one, so every delivery of that occurrence (tick,
     *    primary, backstop) maps to the same bucket even when it arrives late.
     *  - `daily` / `weekday` → `clock:<yyyy-MM-dd>@<HH:mm>`, the day of the
     *    occurrence plus the rule's own clock time. A fire deferred from 08:00
     *    to 23:00 still belongs to the 08:00 slot, exactly like the JS
     *    `fireSlotFor()`.
     *  - `sunrise` → `sun:<yyyy-MM-dd>@<sunrise|sunset>`, one slot per solar
     *    event per day (the wall-clock time moves through the year, the event
     *    does not).
     *  - `screen` / `unlock` → `wake:<counter>`, the persisted wake counter
     *    ([RuleScheduler.claimWakeSlot]). Two deliveries of one pulse share the
     *    counter, hence the slot.
     *  - `battery` / `wifi` → `poll:<occurrence>`, unique for the sampled event
     *    (the service tick passes `now`, the connectivity event path passes its
     *    own receipt time), so a duplicate tick cannot apply twice.
     *  - `bluetooth` → `bt:<occurrence>`, unique for the ACL event the receiver
     *    delivered, so an OEM repeating the connect broadcast cannot apply twice
     *    on top of the persisted device latch.
     */
    private fun slotKeyFor(
        config: JSONObject,
        trigger: String,
        occurrence: Long,
        now: Long
    ): String {
        val reference = if (occurrence > 0L) occurrence else now
        return when (trigger) {
            "daily", "weekday" -> {
                val day = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date(reference))
                // Same default as the JS `clockOf()` / the editor: 08:00.
                val at = config.optString("at", "").ifEmpty { "08:00" }
                "clock:$day@$at"
            }
            "sunrise" -> {
                val day = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date(reference))
                val whenSun = triggerConfig(config).optString("when", "sunrise")
                "sun:$day@${if (whenSun == "sunset") "sunset" else "sunrise"}"
            }
            "screen", "unlock" -> "wake:$reference"
            "battery", "wifi" -> "poll:$reference"
            "bluetooth" -> "bt:$reference"
            else -> "interval:${reference / MINUTE_MS}"
        }
    }

    /** Sources that claim their occurrence before doing any work. */
    private fun isClaimedSource(source: String): Boolean =
        source == SOURCE_ALARM || source == SOURCE_BACKSTOP || source == SOURCE_TICK

    /**
     * Sources from [runScreenEvent] / [catchUpScreenOff]: a screen apply may
     * reuse the prefetched, exactly screen-sized bitmap instead of decoding it
     * again.
     */
    private fun isScreenSource(source: String): Boolean =
        source == SOURCE_SCREEN_OFF ||
            source == SOURCE_SCREEN_OFF_CATCHUP ||
            source == SOURCE_UNLOCK ||
            source == SOURCE_SCREEN_ON_FASTPATH

    /** True for every clock delivery (tick, primary, backstop and the doze retry). */
    private fun isClockSource(source: String): Boolean =
        isClaimedSource(source) || source == SOURCE_RETRY

    /**
     * True for every clock delivery (tick, primary, backstop and the doze retry)
     * and false for a screen / unlock event.
     */
    private fun isAlarmSource(source: String): Boolean = isClockSource(source)

    /**
     * Only a delivery armed with a test gate bypass may consume it: a test alarm
     * is a normal [RuleScheduler.ACTION_FIRE] occurrence, and the tick / a retry
     * must never burn the one-shot bypass that belongs to it.
     *
     * A bypassed delivery skips the event-driven (stale clock) gate, the weekday
     * gate, the slot gate, the interval gate and the occurrence claim, which is
     * what lets the test prove *any* trigger kind end to end.
     */
    private fun consumesTestBypass(source: String): Boolean =
        source == SOURCE_ALARM || source == SOURCE_BACKSTOP

    /**
     * Mirrors `RuleScheduler.BROADCAST_TRIGGERS`: delivered by [ScreenOnReceiver]
     * rather than a clock. `battery` / `wifi` are deliberately **not** in this
     * set any more: the service tick evaluates them, so a tick delivery is their
     * normal path, not a stale alarm.
     *
     * `bluetooth` **is**: it has no clock occurrence either, `RuleScheduler`
     * arms no meaningful next time for it, and the ACL receiver applies it. A
     * clock delivery that reaches one is therefore stale and must not rotate a
     * wallpaper (the event path itself uses [SOURCE_BLUETOOTH_EVENT] and is not
     * clock-gated).
     */
    private fun isBroadcastTrigger(trigger: String): Boolean =
        trigger == "screen" || trigger == "unlock" || trigger == "bluetooth"

    /**
     * Mirrors `RuleScheduler.POLLED_TRIGGERS`: evaluated by the service tick
     * (battery level / SSID), so only a tick — or the retry of a failed tick
     * apply — may deliver one.
     */
    private fun isPolledTrigger(trigger: String): Boolean =
        trigger == "battery" || trigger == "wifi"

    /** The rule's own trigger config (`threshold` / `ssid` / `when`). */
    private fun triggerConfig(config: JSONObject): JSONObject =
        config.optJSONObject("config") ?: JSONObject()

    /**
     * The trigger kind of a persisted rule payload, or null when the payload
     * carries none.
     *
     * `src/native/rules.ts` writes it as the top-level `trigger` string, and that
     * is what every filter used to compare — so a payload that stored it
     * elsewhere (a legacy build, a hand-edited file, a JS shape change) matched
     * no broadcast at all and the rule "never fired". The resolver therefore
     * accepts, in order:
     *
     *  - a top-level scalar under one of [TRIGGER_KEYS] (`trigger`,
     *    `triggerType`, `triggerKind`, `kind`, `type`),
     *  - a nested object under `trigger` (`{"trigger":{"kind":"unlock"}}`) or
     *    under `config` (`{"config":{"trigger":"unlock"}}`),
     *  - `trigger` holding a JSON object **as a string**
     *    (`{"trigger":"{\"kind\":\"unlock\"}"}`).
     *
     * The value is normalised through [normalizeTrigger]: `unlock` /
     * `USER_PRESENT` / `android.intent.action.USER_PRESENT` all resolve to
     * `unlock`, and `screen_off` / `ACTION_SCREEN_OFF` to `screen`. An unknown
     * non-empty value is returned lower-cased, so [applyRulePipeline] keeps
     * treating it as an unknown kind instead of silently turning it into
     * `interval`.
     */
    private fun triggerOf(config: JSONObject): String? {
        directTriggerOf(config)?.let { return it }

        val nested = arrayOf(config.optJSONObject("trigger"), config.optJSONObject("config"))
        nested.forEach { object_ ->
            if (object_ != null) directTriggerOf(object_)?.let { return it }
        }

        // `trigger` as a serialized object: a text field that was JSON-encoded
        // twice survives a round-trip through SharedPreferences as a string.
        val raw = config.optString("trigger", "")
        if (raw.startsWith("{")) {
            val parsed = runCatching { JSONObject(raw) }.getOrNull()
            if (parsed != null) directTriggerOf(parsed)?.let { return it }
        }
        return null
    }

    /** The first scalar value under one of [TRIGGER_KEYS], normalised. */
    private fun directTriggerOf(config: JSONObject): String? {
        TRIGGER_KEYS.forEach { key ->
            val value = config.opt(key)
            if (value == null || value === JSONObject.NULL) return@forEach
            if (value !is String) return@forEach
            val normalized = normalizeTrigger(value)
            if (normalized.isNotEmpty()) return normalized
        }
        return null
    }

    /**
     * Map a stored trigger spelling onto the eight canonical kind names.
     *
     * The two broadcast triggers exist under two names in the platform: the
     * editor / JS store says `screen` / `unlock` while the system calls the
     * broadcasts `ACTION_SCREEN_OFF` / `ACTION_USER_PRESENT`. Both spellings are
     * accepted, so a payload built from the action name still matches the rule
     * filter. An unknown value is returned trimmed and lower-cased.
     */
    private fun normalizeTrigger(raw: String): String {
        val text = raw.trim().lowercase(Locale.US)
        return when (text) {
            "", "null", "none", "unknown" -> ""
            "unlock", "unlocked", "user_present", "userpresent", "user-present",
            "action_user_present", "android.intent.action.user_present" -> "unlock"
            "screen", "screen_off", "screenoff", "screen-off",
            "action_screen_off", "android.intent.action.screen_off" -> "screen"
            else -> text
        }
    }

    /**
     * Whether a persisted rule is active.
     *
     * Presence in the scheduler's rule store **is** the active flag: `syncRules`
     * writes the enabled set and [RuleScheduler.cancelAllExcept] drops
     * everything else, which is why [RuleScheduler.readConfigs] only returns
     * active payloads. A payload that carries an explicit flag is still honoured
     * (`enabled` / `active` / `disabled`), so a rule disabled by a future JS
     * version cannot be rotated by an old native build.
     */
    private fun isActiveRule(config: JSONObject): Boolean = when {
        config.has("enabled") -> config.optBoolean("enabled", true)
        config.has("active") -> config.optBoolean("active", true)
        config.has("disabled") -> !config.optBoolean("disabled", false)
        else -> true
    }

    // --------------------------------------------------------- trigger conditions

    /**
     * The live verdict of one trigger condition.
     *
     * [met] is `null` when the device state cannot be read at all: the platform
     * refused a battery level, or the SSID needs a location grant the app does
     * not hold (API 27+ redacts the name without `ACCESS_FINE_LOCATION`).
     * "Unknown" is not the same as "false" — the pipeline skips the write in both
     * cases, but the log says which one it was, so the self-check screen can
     * point at the missing grant instead of at a condition that never applies.
     */
    private class ConditionVerdict(val met: Boolean?, val detail: String)

    /**
     * One trigger, sampled once per delivery.
     *
     * [dueText] is the human `下次可触发` string **every** trigger reports (the
     * diagnostics screen shows it in the ring buffer and the rule editor previews
     * the same wording); [shortLabel] is the compact condition form kept in
     * `nextLabel=` for `nextDueLabel()` parity in `src/store/ruleEngine.ts`;
     * [condition] is null for the triggers whose "due" is an alarm / broadcast
     * rather than a device state — those are already gated by the scheduler and
     * by the receiver, and re-reading a device state here would only duplicate
     * that decision.
     */
    private class TriggerState(
        val dueText: String,
        val shortLabel: String,
        val condition: ConditionVerdict?
    )

    /**
     * The `battery` latch key of [RuleScheduler].
     *
     * The latch has to be **shared**: the service tick sets it before it hands
     * the occurrence over, and this runner clears it again when the write failed
     * so the next 15 s sample can retry. `batteryLatchedKey` in RuleScheduler is
     * private, so the name is repeated here — next to the only place on this side
     * that reads or writes it — instead of moving the latch to a second store,
     * which would let the two latches disagree.
     */
    private fun batteryLatchKey(ruleId: String): String = "rule:$ruleId:batteryLatched"

    /** See [batteryLatchKey]: the SSID the rule last applied for ("" = none). */
    private fun wifiLatchKey(ruleId: String): String = "rule:$ruleId:wifiLastSsid"

    /** The scheduler's rule store: the payloads and the trigger latches. */
    private fun ruleStore(context: Context): SharedPreferences =
        context.applicationContext
            .getSharedPreferences(RuleScheduler.PREFS_NAME, Context.MODE_PRIVATE)

    /** The runner's own condition bookkeeping (see [CONDITION_PREFS]). */
    private fun conditionStore(context: Context): SharedPreferences =
        context.applicationContext
            .getSharedPreferences(CONDITION_PREFS, Context.MODE_PRIVATE)

    private fun readBatteryLatch(context: Context, ruleId: String): Boolean = try {
        ruleStore(context).getBoolean(batteryLatchKey(ruleId), false)
    } catch (error: Throwable) {
        Log.e(TAG, "could not read the battery latch of $ruleId", error)
        false
    }

    /**
     * Persist the `battery` latch, synchronously like the scheduler does: the
     * next tick runs on another thread and must see the released latch
     * immediately after a failed write.
     */
    private fun writeBatteryLatch(context: Context, ruleId: String, latched: Boolean) {
        try {
            ruleStore(context).edit().putBoolean(batteryLatchKey(ruleId), latched).commit()
        } catch (error: Throwable) {
            Log.e(TAG, "could not write the battery latch of $ruleId", error)
        }
    }

    private fun readWifiLatch(context: Context, ruleId: String): String = try {
        ruleStore(context).getString(wifiLatchKey(ruleId), "").orEmpty()
    } catch (error: Throwable) {
        Log.e(TAG, "could not read the Wi-Fi latch of $ruleId", error)
        ""
    }

    /** Persist the `wifi` latch ("" = no connection latched), synchronously. */
    private fun writeWifiLatch(context: Context, ruleId: String, ssid: String) {
        try {
            ruleStore(context).edit().putString(wifiLatchKey(ruleId), ssid).commit()
        } catch (error: Throwable) {
            Log.e(TAG, "could not write the Wi-Fi latch of $ruleId", error)
        }
    }

    /**
     * The `bluetooth` latch key: the device name / address the rule last applied
     * for ("" = none).
     *
     * It lives in the scheduler's rule store next to the payload, like
     * [wifiLatchKey]. `RuleScheduler` has no Bluetooth evaluator yet, so this
     * latch is owned by [evaluateBluetoothEvent] alone; naming it
     * `rule:<id>:bluetoothLastDevice` keeps it in the same per-rule namespace as
     * the other trigger latches (`batteryLatched`, `wifiLastSsid`).
     */
    private fun bluetoothLatchKey(ruleId: String): String = "rule:$ruleId:bluetoothLastDevice"

    private fun readBluetoothLatch(context: Context, ruleId: String): String = try {
        ruleStore(context).getString(bluetoothLatchKey(ruleId), "").orEmpty()
    } catch (error: Throwable) {
        Log.e(TAG, "could not read the Bluetooth latch of $ruleId", error)
        ""
    }

    /** Persist the `bluetooth` latch ("" = no device latched), synchronously. */
    private fun writeBluetoothLatch(context: Context, ruleId: String, device: String) {
        try {
            ruleStore(context).edit().putString(bluetoothLatchKey(ruleId), device).commit()
        } catch (error: Throwable) {
            Log.e(TAG, "could not write the Bluetooth latch of $ruleId", error)
        }
    }

    /**
     * Release the polled-trigger latch after a failed write, so the next 15 s
     * sample retries the same condition.
     *
     * [RuleScheduler] latches a `battery` threshold crossing / a Wi-Fi connection
     * **before** the apply, which is what keeps a slow wallpaper write from being
     * decided twice. The flip side: a write that failed would leave the latch
     * set, and the rule would stay silent until the battery climbed 5 % above the
     * threshold or the phone joined the network again — exactly the "the
     * threshold does not fire" failure this path fixes.
     *
     * The release is **bounded** ([MAX_CONDITION_RETRIES] per
     * [CONDITION_RETRY_EPISODE_MS] episode) and skipped entirely for a rule with
     * no images: a rule that can never write must not re-decode every 15 s while
     * the battery is low. Exhausting the budget leaves the latch set, so the rule
     * waits for its next crossing / connection instead of spinning.
     */
    private fun releaseConditionLatch(
        context: Context,
        ruleId: String,
        trigger: String,
        config: JSONObject,
        reason: String
    ) {
        if (trigger != "battery" && trigger != "wifi") return
        if (readIds(config).isEmpty()) {
            note(
                "rule=$ruleId trigger=$trigger step=condition-latch-keep " +
                    "reason=no-images detail=${reason.take(DETAIL_MAX)}"
            )
            return
        }

        val now = System.currentTimeMillis()
        val stored = readRetryEpisode(context, ruleId, trigger)
        val episode = if (
            stored.startedAt <= 0L || now - stored.startedAt > CONDITION_RETRY_EPISODE_MS
        ) {
            RetryEpisode(0, now)
        } else {
            stored
        }
        if (episode.count >= MAX_CONDITION_RETRIES) {
            note(
                "rule=$ruleId trigger=$trigger step=condition-latch-keep " +
                    "reason=retries-exhausted retries=${episode.count} " +
                    "detail=${reason.take(DETAIL_MAX)}"
            )
            return
        }

        when (trigger) {
            "battery" -> {
                // Not latched means the scheduler did not sample a crossing (an
                // unreadable level) or the latch was already released.
                if (!readBatteryLatch(context, ruleId)) return
                writeBatteryLatch(context, ruleId, false)
            }
            else -> {
                if (readWifiLatch(context, ruleId).isEmpty()) return
                writeWifiLatch(context, ruleId, "")
            }
        }
        val next = RetryEpisode(episode.count + 1, episode.startedAt)
        writeRetryEpisode(context, ruleId, trigger, next)
        note(
            "rule=$ruleId trigger=$trigger step=condition-latch-reset " +
                "reason=write-failed retry=${next.count}/$MAX_CONDITION_RETRIES " +
                "detail=${reason.take(DETAIL_MAX)}"
        )
    }

    /** A retry episode of one trigger: `<count>|<firstFailureAt>`. */
    private class RetryEpisode(val count: Int, val startedAt: Long)

    private fun retryKey(ruleId: String, trigger: String): String = "rule:$ruleId:retry:$trigger"

    private fun readRetryEpisode(
        context: Context,
        ruleId: String,
        trigger: String
    ): RetryEpisode {
        val raw = try {
            conditionStore(context).getString(retryKey(ruleId, trigger), null)
        } catch (error: Throwable) {
            Log.e(TAG, "could not read the retry episode of $ruleId", error)
            null
        }
        val parts = raw?.split('|')
        return RetryEpisode(
            parts?.getOrNull(0)?.toIntOrNull() ?: 0,
            parts?.getOrNull(1)?.toLongOrNull() ?: 0L
        )
    }

    private fun writeRetryEpisode(
        context: Context,
        ruleId: String,
        trigger: String,
        episode: RetryEpisode
    ) {
        try {
            conditionStore(context)
                .edit()
                .putString(retryKey(ruleId, trigger), "${episode.count}|${episode.startedAt}")
                .apply()
        } catch (error: Throwable) {
            Log.e(TAG, "could not persist the retry episode of $ruleId", error)
        }
    }

    /** A successful write ends every retry episode of the rule. */
    private fun clearConditionRetries(context: Context, ruleId: String) {
        try {
            conditionStore(context)
                .edit()
                .remove(retryKey(ruleId, "battery"))
                .remove(retryKey(ruleId, "wifi"))
                .apply()
        } catch (error: Throwable) {
            Log.e(TAG, "could not clear the retry episodes of $ruleId", error)
        }
    }

    /**
     * Sample [trigger] once and return both its human "next due" text and the
     * verdict the pipeline gates on:
     *
     *   battery   低于 20% 时（当前 63%）     the level read now, +5 % hysteresis
     *   wifi      连接「家」时（当前 家）     the SSID read now, latch per connection
     *   sunrise   日出 06:42（明天）          the local time the scheduler computed
     *   daily     每天 08:00                  from `at`
     *   weekday   工作日 08:00                from `at` + `days`
     *   interval  每 240 分钟                 from the stored interval
     *   screen    下次熄屏时                  broadcast driven
     *   unlock    下次解锁时                  broadcast driven
     *
     * Never throws: a sampling failure degrades to a static wording and **no**
     * condition gate, so a broken sensor can never block a clock rule.
     */
    private fun sampleTrigger(
        context: Context,
        ruleId: String,
        config: JSONObject,
        trigger: String,
        now: Long
    ): TriggerState = try {
        val ruleConfig = triggerConfig(config)
        when (trigger) {
            "battery" -> {
                val threshold = ruleConfig.optInt("threshold", 20).coerceIn(0, 100)
                val reset = (threshold + BATTERY_RESET_MARGIN).coerceAtMost(100)
                val short = "低于 $threshold% 时"
                val sample = batterySample(context)
                val level = sample.percent
                if (level == null) {
                    val reason = sample.error ?: "无法读取当前电量"
                    TriggerState(
                        "$short（$reason）",
                        short,
                        ConditionVerdict(null, reason)
                    )
                } else {
                    var latched = readBatteryLatch(context, ruleId)
                    // The hysteresis the trigger promises: the latch releases only
                    // once the level is back above threshold + 5 %, so a level
                    // hovering at the threshold cannot fire on every tick.
                    if (latched && level > reset) {
                        writeBatteryLatch(context, ruleId, false)
                        latched = false
                        note(
                            "rule=$ruleId trigger=battery step=condition-latch-reset " +
                                "reason=recovered level=$level% reset=$reset%"
                        )
                    }
                    val due = if (latched) {
                        "$short（当前 $level%，已触发，回到 $reset% 以上才复位）"
                    } else {
                        "$short（当前 $level%）"
                    }
                    TriggerState(
                        due,
                        short,
                        ConditionVerdict(
                            level < threshold,
                            "level=$level% threshold=$threshold% reset=$reset% latched=$latched"
                        )
                    )
                }
            }

            "wifi" -> {
                val target = ruleConfig.optString("ssid", "").trim()
                val short = if (target.isEmpty()) "连接 Wi-Fi 时" else "连接「$target」时"
                val sample = ssidSample(context)
                val ssid = sample.ssid
                if (ssid == null) {
                    val reason = sample.error ?: "无法读取当前 Wi-Fi 名称"
                    noteSsidFailureOnce(context, ruleId, reason)
                    TriggerState("$short（$reason）", short, ConditionVerdict(null, reason))
                } else {
                    // A readable SSID clears the "already logged" key: a later
                    // failure is a new episode and deserves its own line.
                    forgetSsidFailure(context, ruleId)
                    val latched = readWifiLatch(context, ruleId)
                    val met = ssid.isNotEmpty() && (target.isEmpty() || ssid == target)
                    val connected = if (ssid.isEmpty()) "未连接 Wi-Fi" else "当前 $ssid"
                    val latchedText = if (latched.isEmpty()) "none" else latched
                    TriggerState(
                        "$short（$connected）",
                        short,
                        ConditionVerdict(
                            met,
                            "ssid=${if (ssid.isEmpty()) "none" else ssid} " +
                                "target=${if (target.isEmpty()) "any" else target} " +
                                "latched=$latchedText"
                        )
                    )
                }
            }

            "bluetooth" -> {
                // The ACL receiver is the condition: it matches the device name
                // before an apply is ever attempted ([evaluateBluetoothEvent]),
                // and there is no cheap "is this device still connected" read
                // that does not need the adapter / permission. The due text is
                // therefore the configured target, never a guess.
                val target = ruleConfig.optString("name", "").trim()
                val short = if (target.isEmpty()) "连接蓝牙设备时" else "连接「$target」时"
                TriggerState("下次$short", short, null)
            }

            "sunrise" -> {
                val sunset = sunEventOf(config) == "sunset"
                val word = if (sunset) "日落" else "日出"
                val armed = readArmedNext(context, ruleId)
                val whenText = when {
                    armed <= 0L -> "尚未排期（服务 tick 会重新计算）"
                    armed <= now -> "${clockText(armed, "HH:mm")}（已到点，等服务 tick）"
                    else -> "${clockText(armed, "HH:mm")}（${dayWord(armed, now)}）"
                }
                // This delivery is the runner's one chance to keep the solar plan
                // fresh without an alarm of its own: arm the midnight recompute so
                // tomorrow's sunrise / sunset is computed from tomorrow's date.
                ensureSolarMidnightRecompute(context)
                note(
                    "rule=$ruleId trigger=sunrise step=solar event=${sunEventOf(config)} " +
                        "armed=${fireTimeText(armed)} due=${dayWord(armed, now)}"
                )
                TriggerState("$word $whenText", "${word}时", null)
            }

            "daily" -> {
                val at = config.optString("at", "").ifEmpty { "08:00" }
                TriggerState("每天 $at", "每天 $at", null)
            }

            "weekday" -> {
                val at = config.optString("at", "").ifEmpty { "08:00" }
                val text = "${weekdayText(readDays(config))} $at"
                TriggerState(text, text, null)
            }

            "interval" -> {
                val stored = RuleScheduler.readIntervalMs(context, ruleId) / MINUTE_MS
                val minutes = if (stored > 0L) {
                    stored
                } else {
                    ruleConfig.optLong("minutes", 0L)
                }
                val text = intervalText(minutes)
                TriggerState(text, text, null)
            }

            "screen" -> TriggerState("下次熄屏时", "每次熄屏时", null)

            "unlock" -> TriggerState("下次解锁时", "每次解锁时", null)

            // 光栅壁纸: no clock, no weekday set — enabling the rule applies the
            // saved stack and the engine then stays applied.
            "parallax" -> TriggerState(
                "启用即生效（应用启动 / 壁纸变化时保持）",
                "启用光栅壁纸时",
                null
            )

            else -> TriggerState("未识别的触发（$trigger）", "", null)
        }
    } catch (error: Throwable) {
        Log.e(TAG, "could not sample the $trigger trigger of $ruleId", error)
        TriggerState("无法读取触发条件（${describe(error).take(DETAIL_MAX)}）", "", null)
    }

    /** A battery reading: the level, or why there is none. */
    private class BatterySample(val percent: Int?, val error: String? = null)

    /**
     * The current battery percentage.
     *
     * `BatteryManager.BATTERY_PROPERTY_CAPACITY` is the cheap, documented query
     * (no receiver, no sticky intent); the `ACTION_BATTERY_CHANGED` sticky
     * broadcast is the fallback for a device whose property read is not
     * implemented. Both are tries at the same number, so a null result really is
     * "the platform would not tell us" and is reported with that reason.
     */
    @Suppress("DEPRECATION")
    private fun batterySample(context: Context): BatterySample {
        val manager = context.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
        if (manager != null) {
            try {
                val level = manager.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
                if (level in 0..100) return BatterySample(level)
            } catch (error: Throwable) {
                Log.w(TAG, "BatteryManager capacity unavailable; reading the sticky intent", error)
            }
        }
        return try {
            val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
            val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
            if (level >= 0 && scale > 0) {
                BatterySample((level * 100f / scale).roundToInt().coerceIn(0, 100))
            } else {
                BatterySample(null, "系统没有返回电量（BatteryManager 与电池广播都不可用）")
            }
        } catch (error: Throwable) {
            BatterySample(null, "读取电量失败：${describe(error)}")
        }
    }

    /** An SSID read: the connected network ("" = none), or why there is none. */
    private class SsidSample(val ssid: String?, val error: String? = null)

    /**
     * The SSID the device is connected to.
     *
     * `WifiManager.connectionInfo` is the only API that exposes the name to a
     * background service, and API 27+ redacts it unless the app holds
     * `ACCESS_FINE_LOCATION` **and** location is switched on. Both cases get their
     * own reason, so the self-check screen can name the missing grant instead of
     * reporting a bare "not connected".
     */
    @Suppress("DEPRECATION")
    private fun ssidSample(context: Context): SsidSample {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val granted = context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) ==
                PackageManager.PERMISSION_GRANTED
            if (!granted) {
                return SsidSample(
                    null,
                    "读不到 Wi-Fi 名称：未授予定位权限（API 27+ 必需），" +
                        "请在权限页开启定位后重试"
                )
            }
        }

        val manager = context.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            ?: return SsidSample(null, "这台设备没有 WifiManager")
        val info = try {
            manager.connectionInfo
        } catch (error: Throwable) {
            return SsidSample(null, "读取 Wi-Fi 连接信息失败：${describe(error)}")
        }
        if (info == null) return SsidSample(null, "WifiManager 没有返回连接信息")

        // -1 is the platform's "not connected" network id.
        if (info.networkId == -1) return SsidSample("")

        var ssid = info.ssid.orEmpty()
        if (ssid.length >= 2 && ssid.startsWith("\"") && ssid.endsWith("\"")) {
            ssid = ssid.substring(1, ssid.length - 1)
        }
        if (ssid.isEmpty() || ssid == "<unknown ssid>") {
            return SsidSample(
                null,
                "Wi-Fi 名称被系统隐藏（<unknown ssid>）：请开启定位并授予定位权限"
            )
        }
        return SsidSample(ssid)
    }

    /**
     * Log an SSID read failure **once** per rule and reason.
     *
     * The service tick samples the SSID every 15 s; a device that cannot expose
     * the name (no location grant) would otherwise write the same line into the
     * 160-line ring buffer forever and push every other attempt out of it. The
     * reason is persisted so a process restart does not repeat it either, and a
     * successful read forgets it ([forgetSsidFailure]), so a *new* failure
     * episode is logged again.
     */
    private fun noteSsidFailureOnce(context: Context, ruleId: String, reason: String) {
        val text = reason.take(DETAIL_MAX)
        try {
            val store = conditionStore(context)
            val key = "rule:$ruleId:$KEY_SSID_FAILURE"
            if (store.getString(key, null) == text) return
            store.edit().putString(key, text).apply()
        } catch (error: Throwable) {
            Log.e(TAG, "could not remember the SSID read failure of $ruleId", error)
        }
        note("rule=$ruleId trigger=wifi step=ssid-unreadable reason=$text")
    }

    /** A successful SSID read: the next failure is a new episode worth logging. */
    private fun forgetSsidFailure(context: Context, ruleId: String) {
        try {
            conditionStore(context)
                .edit()
                .remove("rule:$ruleId:$KEY_SSID_FAILURE")
                .apply()
        } catch (error: Throwable) {
            Log.e(TAG, "could not clear the SSID read failure of $ruleId", error)
        }
    }

    /**
     * The next occurrence [RuleScheduler] has armed for [ruleId], or 0.
     *
     * Read through the public schedule report instead of a preference key: the
     * value is then whatever the scheduler really persisted, so the diagnostics
     * line can never disagree with the alarm that is actually pending.
     */
    private fun readArmedNext(context: Context, ruleId: String): Long = try {
        RuleScheduler.scheduledRules(context).firstOrNull { it.id == ruleId }?.at ?: 0L
    } catch (error: Throwable) {
        Log.e(TAG, "could not read the armed next time of $ruleId", error)
        0L
    }

    /** `sunrise` / `sunset`, exactly as the rule's `config.when` says. */
    private fun sunEventOf(config: JSONObject): String =
        if (triggerConfig(config).optString("when", "sunrise") == "sunset") "sunset" else "sunrise"

    /** A calendar time in [pattern] (local), or "" for an unset (0) time. */
    private fun clockText(at: Long, pattern: String): String = if (at <= 0L) "" else try {
        SimpleDateFormat(pattern, Locale.US).format(Date(at))
    } catch (error: Throwable) {
        ""
    }

    /** A comparable local-day number (`yyyy * 1000 + dayOfYear`). */
    private fun dayIndex(at: Long): Long {
        if (at <= 0L) return 0L
        val calendar = Calendar.getInstance()
        calendar.timeInMillis = at
        return calendar.get(Calendar.YEAR) * 1000L + calendar.get(Calendar.DAY_OF_YEAR)
    }

    /** `今天` / `明天` / `后天` / `N 天后`, from the device's local calendar. */
    private fun dayWord(at: Long, now: Long): String {
        if (at <= 0L) return "未排期"
        val delta = dayIndex(at) - dayIndex(now)
        return when {
            delta == 0L -> "今天"
            delta == 1L -> "明天"
            delta == 2L -> "后天"
            delta > 2L -> "$delta 天后"
            else -> "已过期"
        }
    }

    /**
     * `240` → `每 4 小时`, `90` → `每 90 分钟`. Mirrors the wording of
     * `ruleDefaultName()` in `src/store/ruleEngine.ts`.
     */
    private fun intervalText(minutes: Long): String {
        if (minutes <= 0L) return "间隔未设置"
        if (minutes < 60L) return "每 $minutes 分钟"
        val hours = minutes / 60.0
        val shown = if (hours % 1.0 == 0.0) {
            hours.toLong().toString()
        } else {
            String.format(Locale.US, "%.2f", hours).trimEnd('0').trimEnd('.')
        }
        return "每 $shown 小时"
    }

    /**
     * `周一、周三`, with the editor's presets named: 工作日 (Mon–Fri), 周末
     * (Sun+Sat) and 每天 (all seven) are what the chips say, so the diagnostics
     * line uses the same words instead of a day list.
     */
    private fun weekdayText(days: Set<Int>): String {
        if (days.isEmpty()) return "未选择星期"
        if (days.size == 7) return "每天"
        if (days == setOf(1, 2, 3, 4, 5)) return "工作日"
        if (days == setOf(0, 6)) return "周末"
        val names = arrayOf("日", "一", "二", "三", "四", "五", "六")
        return days.sorted().joinToString("、") { "周${names[it]}" }
    }

    /**
     * The one background timer the runner owns: the local-midnight solar
     * recompute.
     *
     * A sunrise / sunset time moves every day, so the occurrence armed yesterday
     * must not be the one applied tomorrow. The service tick cannot do this (it
     * only fires a rule that is already due) and a sunrise rule may deliver
     * nothing until its own event, so the runner keeps a single daemon thread
     * that wakes just after local midnight, recomputes every sunrise rule through
     * [RuleScheduler.scheduleNext] — which re-derives the time from the stored
     * coordinates, persists it and re-arms the alarm — and logs the times it
     * computed. The timer re-arms itself for the following midnight; a process
     * restart drops it, and the next sunrise delivery arms it again.
     */
    private val solarTimer: ScheduledExecutorService by lazy {
        Executors.newSingleThreadScheduledExecutor { runnable ->
            Thread(runnable, "wallflow-solar").apply { isDaemon = true }
        }
    }

    /** True while a midnight recompute is queued on [solarTimer]. */
    private val solarMidnightPending = AtomicBoolean(false)

    /** Queue the next local-midnight recompute once; safe to call repeatedly. */
    private fun ensureSolarMidnightRecompute(context: Context) {
        if (!solarMidnightPending.compareAndSet(false, true)) return
        val appContext = context.applicationContext
        val now = System.currentTimeMillis()
        val delay = millisUntilNextLocalMidnight(now) + MIDNIGHT_GRACE_MS
        try {
            solarTimer.schedule(
                { runSolarMidnightRecompute(appContext) },
                delay,
                TimeUnit.MILLISECONDS
            )
            note("source=service step=solar-midnight armed inMs=$delay")
        } catch (error: Throwable) {
            solarMidnightPending.set(false)
            Log.e(TAG, "could not schedule the solar midnight recompute", error)
        }
    }

    /**
     * Recompute and re-arm every `sunrise` rule just after the local date
     * changed, and log the computed times of each one: the occurrence that was
     * armed before midnight and the one that replaces it.
     *
     * Runs on [solarTimer]. One broken rule must not stop the others, and the
     * timer always arms the next midnight — even when no sunrise rule exists
     * right now, because one may be added before then and one task a day costs
     * nothing.
     */
    private fun runSolarMidnightRecompute(context: Context) {
        solarMidnightPending.set(false)
        val startedAt = SystemClock.elapsedRealtime()
        var rules = 0
        var armed = 0
        try {
            RuleScheduler.readConfigs(context).forEach { (ruleId, config) ->
                if (triggerOf(config) != "sunrise") return@forEach
                rules += 1
                val previous = readArmedNext(context, ruleId)
                val next = try {
                    RuleScheduler.scheduleNext(context, ruleId)
                } catch (error: Throwable) {
                    Log.e(TAG, "could not recompute the solar time of $ruleId", error)
                    0L
                }
                if (next > 0L) armed += 1
                note(
                    "rule=$ruleId trigger=sunrise step=solar-midnight " +
                        "event=${sunEventOf(config)} previous=${fireTimeText(previous)} " +
                        "next=${fireTimeText(next)} due=${dayWord(next, System.currentTimeMillis())}"
                )
            }
        } catch (error: Throwable) {
            note(
                "source=service step=solar-midnight result=failed " +
                    "detail=${describe(error).take(DETAIL_MAX)}"
            )
        } finally {
            note(
                "source=service step=solar-midnight result=${if (armed == rules) "ok" else "partial"} " +
                    "rules=$rules armed=$armed elapsedMs=${SystemClock.elapsedRealtime() - startedAt}"
            )
            ensureSolarMidnightRecompute(context)
        }
    }

    /** Millis from [now] to the next local midnight (at least one minute). */
    private fun millisUntilNextLocalMidnight(now: Long): Long {
        val calendar = Calendar.getInstance()
        calendar.timeInMillis = now
        calendar.add(Calendar.DAY_OF_YEAR, 1)
        calendar.set(Calendar.HOUR_OF_DAY, 0)
        calendar.set(Calendar.MINUTE, 0)
        calendar.set(Calendar.SECOND, 0)
        calendar.set(Calendar.MILLISECOND, 0)
        val delay = calendar.timeInMillis - now
        return if (delay > 0L) delay else MINUTE_MS
    }

    /** `days` is a JS `Date.getDay()` list: Sunday = 0 ... Saturday = 6. */
    private fun readDays(config: JSONObject): Set<Int> {
        val array = config.optJSONArray("days") ?: return emptySet()
        val days = mutableSetOf<Int>()
        for (index in 0 until array.length()) {
            val day = array.optInt(index, -1)
            if (day in 0..6) days.add(day)
        }
        return days
    }

    /**
     * A `weekday` rule only fires on the selected days. The check uses the
     * **occurrence** (the alarm's intended day), so a deferred alarm that
     * arrives after midnight still belongs to the selected day it was armed for.
     */
    private fun isDayAllowed(config: JSONObject, reference: Long): Boolean {
        if (triggerOf(config) != "weekday") return true
        val days = readDays(config)
        if (days.isEmpty()) return true
        val calendar = java.util.Calendar.getInstance().apply { timeInMillis = reference }
        return (calendar.get(java.util.Calendar.DAY_OF_WEEK) - 1) in days
    }

    /**
     * Only a real clock delivery may retry: [SOURCE_RETRY] must never arm another
     * retry (that would be an endless loop), and a screen event has no alarm.
     */
    private fun canRetry(source: String): Boolean =
        source == SOURCE_ALARM || source == SOURCE_BACKSTOP || source == SOURCE_TICK

    /**
     * True while the device is not usable — dozing (`isDeviceIdleMode`) or at
     * least not interactive. That is the case requirement "retry once after 15 s"
     * is about: the write may have raced the device going back to sleep.
     */
    private fun isDeviceAsleep(context: Context): Boolean {
        val manager = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
            ?: return false
        return try {
            val idle = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                manager.isDeviceIdleMode
            } else {
                false
            }
            idle || !manager.isInteractive
        } catch (error: Throwable) {
            Log.e(TAG, "could not read the power state", error)
            false
        }
    }

    /**
     * True only while the display is really off (`isInteractive == false`).
     *
     * This is the gate of the catch-up path ([applyScreenOffCatchup]): a resumed
     * Activity always has an interactive display, so "never on Activity resume" is
     * enforced here instead of trusting the caller. An unreadable power state
     * answers false as well — a catch-up must never run on a guess, because the
     * cost of being wrong is a wallpaper the user did not ask for.
     */
    private fun isScreenOff(context: Context): Boolean {
        val manager = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
            ?: return false
        return try {
            !manager.isInteractive
        } catch (error: Throwable) {
            Log.e(TAG, "could not read the screen state", error)
            false
        }
    }

    /**
     * A `PARTIAL_WAKE_LOCK` for at most [timeoutMs], or null.
     *
     * [timeoutMs] is a hard cap, not a hint: it means a crash mid-apply can never
     * leave the CPU pinned. The screen-off event uses a shorter cap and its own
     * [tag] than one wallpaper write ([WAKE_LOCK_TIMEOUT_MS] / [WAKE_LOCK_TAG]).
     */
    private fun acquireWakeLock(
        context: Context,
        timeoutMs: Long = WAKE_LOCK_TIMEOUT_MS,
        tag: String = WAKE_LOCK_TAG
    ): PowerManager.WakeLock? {
        val manager = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
            ?: return null
        return try {
            manager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, tag).apply {
                setReferenceCounted(false)
                acquire(timeoutMs)
            }
        } catch (error: Throwable) {
            // Losing the lock is not fatal: the write is only best-effort faster.
            Log.e(TAG, "could not acquire the rule wake lock", error)
            null
        }
    }

    private fun releaseWakeLock(lock: PowerManager.WakeLock?) {
        if (lock == null) return
        try {
            if (lock.isHeld) lock.release()
        } catch (error: Throwable) {
            Log.e(TAG, "could not release the rule wake lock", error)
        }
    }

    /**
     * [RuleScheduler.scheduleNext] that can never take the attempt down with it.
     *
     * `bluetooth` is deliberately excepted: it has no clock occurrence, and
     * [RuleScheduler.scheduleNext] cancels a rule whose next fire time is 0 — so
     * asking it for one would delete the ACL-driven rule right after its first
     * successful apply. Keeping the payload is what lets the next ACL connect
     * fire again; the receiver is the schedule. (The scheduler's own tick still
     * sees the rule as a clock rule and needs `bluetooth` in its event-trigger
     * set; that file is outside this task's scope and is called out in the
     * notes.)
     */
    private fun safeScheduleNext(context: Context, ruleId: String, trigger: String): Long = try {
        if (trigger == "bluetooth") {
            note(
                "rule=$ruleId trigger=bluetooth step=event-driven " +
                    "detail=no-clock-occurrence"
            )
            0L
        } else {
            RuleScheduler.scheduleNext(context, ruleId)
        }
    } catch (error: Throwable) {
        Log.e(TAG, "rule $ruleId could not arm its next alarm", error)
        0L
    }

    /** `onFinished` must run exactly once and must never throw into the receiver. */
    private fun safeFinish(onFinished: () -> Unit) {
        try {
            onFinished()
        } catch (error: Throwable) {
            Log.e(TAG, "rule completion callback failed", error)
        }
    }

    /** Queue [job]; false when the executor refused it, so the caller can finish. */
    private fun submit(job: Runnable): Boolean = try {
        worker.execute(job)
        true
    } catch (error: Throwable) {
        Log.e(TAG, "could not start the background wallpaper worker", error)
        false
    }

    /** Queue [job] on the screen executor; false when it refused it. */
    private fun submitTo(executor: Executor, job: Runnable): Boolean = try {
        executor.execute(job)
        true
    } catch (error: Throwable) {
        Log.e(TAG, "could not start the screen wallpaper worker", error)
        false
    }

    private fun eventStore(context: Context): SharedPreferences =
        context.applicationContext
            .getSharedPreferences(EVENT_PREFS, Context.MODE_PRIVATE)

    /** One stamp per event kind: a lock / unlock pair may each fire its own rule. */
    private fun lastEventKey(event: ScreenEvent) = "last_${event.trigger}"

    // ------------------------------------------------------------ logging

    /**
     * The one line per attempt: rule id, rule trigger, source, result and the
     * next fire time, plus optional image / detail. Also kept in the ring buffer
     * that `getRuleLog` returns to JS.
     */
    private fun report(
        attempt: Attempt,
        detail: String? = null,
        cause: Throwable? = null
    ): Attempt {
        val line = buildString {
            append("rule=").append(attempt.ruleId)
            append(" trigger=").append(attempt.trigger.ifEmpty { "unknown" })
            append(" source=").append(attempt.source)
            append(" result=").append(attempt.result)
            append(" next=").append(fireTimeText(attempt.nextFireAt))
            if (!attempt.wallpaperId.isNullOrEmpty()) {
                append(" image=").append(attempt.wallpaperId)
            }
            if (!detail.isNullOrBlank()) {
                append(" detail=").append(detail.take(DETAIL_MAX))
            }
        }
        note(line)
        if (cause != null) Log.e(TAG, line, cause)
        return attempt
    }

    /** Log one line and keep it in the ring buffer (newest last, [LOG_CAPACITY] max). */
    private fun note(line: String) {
        Log.i(TAG, line)
        synchronized(logLock) {
            logRing.add(line)
            while (logRing.size > LOG_CAPACITY) logRing.removeAt(0)
        }
    }

    /** A fire time that reads both as a local clock time and as epoch millis. */
    private fun fireTimeText(at: Long): String {
        if (at <= 0L) return "none"
        return try {
            "${SimpleDateFormat("MM-dd HH:mm:ss", Locale.US).format(Date(at))}/$at"
        } catch (error: Throwable) {
            at.toString()
        }
    }

    /** The most useful one-line description of a failure. */
    private fun describe(error: Throwable): String {
        val detail = error.message?.trim().orEmpty()
        return if (detail.isEmpty()) error.javaClass.simpleName else detail
    }
}

/**
 * The last [capacity] finished, exactly screen-sized bitmaps of the screen path.
 *
 * Keyed by image id **and** display size: a rotation to a different size must not
 * reuse a bitmap of the wrong dimensions, while the same image at the same size
 * is exactly the repeat a screen-off / screen-on pair produces. The saved framing
 * is checked as well, because it is baked into the pixels — a changed scale /
 * offset is a miss, not a stale wallpaper. Access order is LRU: a hit moves the
 * entry to the most-recently-used end, a new bitmap evicts the oldest one and
 * recycles its pixels.
 *
 * Ownership: a bitmap put here belongs to the cache until it is evicted, so a
 * caller that wrote it to the wallpaper service must not recycle it. Only the
 * screen path uses this cache, and that path runs on one screen worker, so the
 * lock only covers the service-restart edge where two executors briefly coexist.
 */
private class ScreenBitmapCache(private val capacity: Int) {
    private class Entry(
        val imageId: String,
        val width: Int,
        val height: Int,
        val scale: Double,
        val offsetX: Double,
        val offsetY: Double,
        val bitmap: Bitmap
    )

    /** Oldest first; the last entry is the most recently used. */
    private val entries = ArrayList<Entry>(capacity + 1)

    /**
     * The finished bitmap of [imageId] at [size], or null.
     *
     * The entry is keyed by image id + size, but the framing is part of the
     * rendered pixels: an entry whose saved scale / offset changed is a miss (the
     * caller re-frames and [put] replaces it), never a stale wallpaper.
     */
    @Synchronized
    fun get(
        imageId: String,
        size: WallpaperSize,
        scale: Double,
        offsetX: Double,
        offsetY: Double
    ): Bitmap? {
        val index = indexOf(imageId, size)
        if (index < 0) return null
        val entry = entries[index]
        if (entry.bitmap.isRecycled) {
            entries.removeAt(index)
            return null
        }
        if (entry.scale != scale || entry.offsetX != offsetX || entry.offsetY != offsetY) {
            // The saved framing changed: the pixels are stale. Treat it as a miss;
            // put() replaces the entry (and recycles it) right afterwards.
            return null
        }
        entries.removeAt(index)
        entries.add(entry)
        return entry.bitmap
    }

    @Synchronized
    fun put(
        imageId: String,
        size: WallpaperSize,
        scale: Double,
        offsetX: Double,
        offsetY: Double,
        bitmap: Bitmap
    ) {
        val index = indexOf(imageId, size)
        if (index >= 0) {
            val previous = entries.removeAt(index)
            if (previous.bitmap !== bitmap) recycle(previous.bitmap)
        }
        entries.add(
            Entry(imageId, size.width, size.height, scale, offsetX, offsetY, bitmap)
        )
        while (entries.size > capacity) recycle(entries.removeAt(0).bitmap)
    }

    private fun indexOf(imageId: String, size: WallpaperSize): Int =
        entries.indexOfFirst {
            it.imageId == imageId && it.width == size.width && it.height == size.height
        }

    private fun recycle(bitmap: Bitmap) {
        try {
            if (!bitmap.isRecycled) bitmap.recycle()
        } catch (error: Throwable) {
            Log.w("WallflowRule", "could not recycle a cached screen bitmap", error)
        }
    }
}
