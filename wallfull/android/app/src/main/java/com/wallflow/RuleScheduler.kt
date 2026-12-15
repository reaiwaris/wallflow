package com.wallflow

import android.Manifest
import android.app.AlarmManager
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import kotlin.math.acos
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.tan
import kotlin.random.Random

/**
 * The persisted schedule behind the service-driven rule engine.
 *
 * Each rule keeps its own JSON payload in the `wallflow_rules` SharedPreferences
 * file, next to the next fire time, its interval, the last successful fire, the
 * last fired slot and the last failure.
 *
 * The rotation state — the cursor, the shuffle bag and the image that was
 * applied last, keyed by rule id **and** screen — deliberately lives in a
 * separate `wallflow_rotation` file that only [peekIndex] / [commitIndex] /
 * [reconcileCursor] touch. `syncRules` is a state push, not a rotation step, and
 * around an app start it cancels and re-adds the same rules (the JS store pushes
 * its still-empty state once before it rehydrates, which cancels everything
 * persisted). Keeping the rotation out of the rule payload is what makes the
 * next switch after a force-stop continue with the next image instead of
 * restarting at the first one: the cursor is never reset by a sync, only mapped
 * through the last applied id and clamped to the new list.
 *
 * The advance itself is `next = (index + 1) % size` ([sequenceIndexAfter]) for
 * `sequence` and a never-empty shuffle bag for `shuffle`: both wrap to the first
 * image and never end, so a six-image rule keeps cycling 1…6 forever — the
 * persisted cursor is what a force-stop preserves, and the modulo is what the
 * next pulse after it applies. A cursor that is `size` (the old "ended" marker)
 * or otherwise outside the list is treated as the step before index 0 and
 * repaired ([normalizeCursor]); it is never persisted back. Every planned step
 * logs `cursor=n/size loop=advance|wrapped`, the regression check for a rotation
 * that stops on its last image.
 *
 * Two halves keep a rule alive without the React Native runtime:
 *
 *  1. **[WallflowService] owns the schedule.** Its 15 s tick calls
 *     [runServiceTick], which applies every persisted rule whose stored next
 *     fire time is due through [RuleRunner.applyRule] — no alarm required. That
 *     is what makes a rule fire while the app is backgrounded or swiped away
 *     from recents, even on OEM builds (ColorOS) that throttle AlarmManager.
 *  2. **AlarmManager is the backup.** [schedule] / [scheduleNext] still arm the
 *     next fire time. If the process is killed, the alarm restarts
 *     [WallflowService], whose start runs one immediate tick: a due rule is
 *     applied once and the next slot is computed from *now* — a backlog of
 *     missed slots is never replayed.
 *
 * Both halves go through the same idempotent [RuleRunner.applyRule] path: an
 * occurrence has one slot key ([RuleRunner] derives it from the trigger) and a
 * slot that already fired is skipped, so a tick and an alarm (or a primary and
 * its 15 s backstop) can never rotate twice.
 *
 * Timers are as precise as the OS allows: when `canScheduleExactAlarms()` is
 * true the next occurrence is armed with `setExactAndAllowWhileIdle`, otherwise
 * the scheduler asks for `setAndAllowWhileIdle` and adds a second alarm
 * [BACKUP_DELAY_MS] later for the same occurrence. Both alarms carry the same
 * [EXTRA_TRIGGER_AT] and [claimTrigger] guarantees exactly one of them applies
 * the wallpaper, so an inexact (deferred) fire cannot rotate twice.
 *
 * While at least one rule is active [WallflowService] is kept running; that also
 * keeps the dynamic `ACTION_SCREEN_OFF` registration alive, see
 * [ScreenOnReceiver]. [onTaskRemoved][WallflowService.onTaskRemoved] does not
 * stop it, and arms a 1 s restart as a belt-and-braces.
 *
 * How each of the eight triggers is evaluated
 * -------------------------------------------
 *  - `interval` — the interval gate in [RuleRunner] (`now - lastFireAt >=
 *    interval`) plus a one-minute slot,
 *  - `daily` / `weekday` — a wall-clock `HH:MM` with the `date@HH:MM` slot; a
 *    weekday rule also checks the selected days (in the scheduler and again in
 *    [RuleRunner]),
 *  - `sunrise` — the local sunrise / sunset computed here from the coordinates
 *    stored in the app settings (06:30 / 18:30 fallback, logged),
 *  - `battery` — sampled in [runServiceTick] and latched below the threshold,
 *  - `wifi` — sampled in [runServiceTick] and latched per connection,
 *  - `screen` / `unlock` — applied by [ScreenOnReceiver] from
 *    `ACTION_SCREEN_OFF` / `ACTION_USER_PRESENT`.
 *
 * [selfCheckReport] describes every persisted rule in one line: its trigger,
 * the next due time (or `event`) and the reason it cannot run, so the
 * diagnostics log never silently drops a trigger kind.
 *
 * Keeping the chain honest — the "it only works while the app is open" guards
 * --------------------------------------------------------------------------
 *  - [WallpaperModule.syncRules] is the only way rules reach this object, so
 *    [cancelAllExcept] (its tail) logs [logScheduleSummary]: `scheduled N rules,
 *    next at …`. A JS push that never happened shows up as `scheduled 0 rules`.
 *  - Every alarm PendingIntent names [RuleAlarmReceiver] explicitly and carries a
 *    `wallflow://rule/<id>/<action>` data uri, so it can always be resolved and
 *    can never be overwritten by another rule's alarm.
 *  - [onAppStart] (from [MainApplication]) ensures the keeper is running and runs
 *    one tick before React Native is even up; [onAppForeground] (from
 *    [MainActivity]) does the same at the one moment a foreground service start
 *    is always allowed.
 *  - [runServiceTick] logs one `step=tick` decision per tick plus one line per
 *    rule it fires, so the self-check screen can prove the loop is alive.
 *  - [scheduledRules] / [scheduledRulesJson] expose what is *really* armed, which
 *    is what the Logs screen shows.
 */
object RuleScheduler {
    const val PREFS_NAME = "wallflow_rules"
    const val ACTION_FIRE = "com.wallflow.action.RULE_FIRE"
    const val EXTRA_RULE_ID = "com.wallflow.extra.RULE_ID"

    /**
     * The rotation state of every rule, in its own SharedPreferences file.
     *
     * The cursor must survive a force-stop *and* the rule being cancelled and
     * re-added by a sync, so it cannot live next to the rule payload ([cancel]
     * deletes that) and it is never read from or written to by JS. It is also
     * keyed by screen, because a rule's lock and home surfaces may rotate
     * different lists.
     */
    const val ROTATION_PREFS_NAME = "wallflow_rotation"

    /** "Nothing applied yet": the next step is index 0, exactly like `-1`. */
    private const val NO_CURSOR = -1

    /** The screen scopes of a rotation cursor. `both` is a scope of its own. */
    const val SCREEN_LOCK = "lock"
    const val SCREEN_HOME = "home"
    const val SCREEN_BOTH = "both"

    /** Every scope a legacy (screen-less) cursor is migrated into. */
    private val SCREEN_SCOPES = arrayOf(SCREEN_LOCK, SCREEN_HOME, SCREEN_BOTH)

    /**
     * The backstop for an inexact fire. `setAndAllowWhileIdle` may be deferred
     * by the OS far past the requested time, so a second alarm fires
     * [BACKUP_DELAY_MS] later for the same occurrence. Either alarm does the
     * work; the other one becomes a no-op through [claimTrigger].
     */
    const val ACTION_FIRE_BACKUP = "com.wallflow.action.RULE_FIRE_BACKUP"

    /**
     * The single doze retry of an occurrence whose apply failed: [RuleRunner]
     * arms it [RETRY_DELAY_MS] later, carrying the same [EXTRA_TRIGGER_AT]. It
     * is deliberately *not* deduplicated by [claimTrigger] (the occurrence was
     * already claimed by the attempt that failed); [RuleRunner] instead uses the
     * per-rule `lastFireAt` to see whether the retry is still needed.
     */
    const val ACTION_FIRE_RETRY = "com.wallflow.action.RULE_FIRE_RETRY"

    /** How long [RuleRunner] waits before its one retry of a failed alarm. */
    const val RETRY_DELAY_MS = 15_000L

    /** The occurrence an alarm belongs to; both alarms of one occurrence share it. */
    const val EXTRA_TRIGGER_AT = "com.wallflow.extra.TRIGGER_AT"

    private const val TAG = "WallflowRule"
    private const val KEY_RULE_IDS = "rule_ids"
    private const val MINUTE_MS = 60_000L
    private const val DEFAULT_DELAY_MS = 60_000L

    /** Longest failure text persisted / logged for one rule. */
    private const val MAX_ERROR_LENGTH = 400

    /** Longest detail appended to one self-check / poll log line. */
    private const val DETAIL_LIMIT = 300

    /** How much later the inexact backstop alarm fires. */
    private const val BACKUP_DELAY_MS = 15_000L

    /**
     * Upper bound for the delay of [armTestAlarm]. A test that asks for more than
     * an hour is a mistake, not a test, and a far-future alarm would replace the
     * rule's real schedule for that long.
     */
    private const val MAX_TEST_DELAY_MS = 60 * 60_000L

    /**
     * How long after its due time a test alarm's gate bypass stays valid. Covers
     * an inexact (deferred) delivery without leaving the gate open for the next
     * real occurrence if the test alarm never arrives at all.
     */
    private const val TEST_BYPASS_GRACE_MS = 2 * 60_000L

    /**
     * Two screen broadcasts closer together than this are the same wake-up. The
     * persisted wake counter ([claimWakeSlot]) does not advance inside this
     * window, so both deliveries of one pulse share a slot and the slot gate in
     * [RuleRunner] applies exactly one wallpaper.
     */
    private const val WAKE_DEBOUNCE_MS = 2_000L

    /**
     * How often the service tick samples the device-state triggers
     * (`battery` / `wifi`). One service tick: the sample is cheap (a
     * `BatteryManager` property and one `WifiManager` call), and the latch keeps
     * a sample from firing more than once per threshold crossing / connection.
     */
    private const val POLL_INTERVAL_MS = WallflowService.TICK_INTERVAL_MS

    /**
     * Hysteresis of the `battery` latch: once a low-battery fire happened, the
     * latch is released only after the level climbs back **above** the threshold
     * by more than this many percent, so a level hovering at the threshold does
     * not fire again and again.
     */
    private const val BATTERY_RESET_MARGIN = 5

    /** The fixed local sunrise / sunset used when no coordinates are stored. */
    private const val SOLAR_FALLBACK_SUNRISE = "06:30"
    private const val SOLAR_FALLBACK_SUNSET = "18:30"

    /** Day-of-year guard when looking for the next solar event. */
    private const val SOLAR_LOOKAHEAD_DAYS = 3

    /**
     * How often the service tick re-records the self-check report. The report is
     * also written on every sync / app start; this periodic copy keeps it inside
     * the [RuleRunner] ring buffer (which the 15 s tick lines rotate through)
     * without flooding it.
     */
    private const val SELF_CHECK_INTERVAL_MS = 5 * 60_000L

    /** Request code of the one "restart the keeper" alarm; not per rule. */
    private const val SERVICE_RESTART_REQUEST = 0x5745

    /** Persisted wake counter / when it last advanced. */
    private const val KEY_WAKE_COUNTER = "wake_counter"
    private const val KEY_WAKE_COUNTER_AT = "wake_counter_at"

    /** When the self-check report was last written to the ring buffer. */
    private const val KEY_SELF_CHECK_AT = "self_check_at"

    /**
     * Scheme of the per-rule data uri that makes each alarm PendingIntent
     * unique. PendingIntent identity is request code **plus** intent
     * (action / data / type / component), so this keeps two rules — or two
     * alarms of one rule — from ever replacing each other, even in the
     * (unlikely) case of a [requestCode] hash collision.
     */
    private const val DATA_SCHEME = "wallflow"

    /**
     * True once [verifyReceiver] looked at the merged manifest for this process;
     * the check (and its one log line) must not repeat on every sync.
     */
    @Volatile
    private var receiverVerified = false

    /** `ruleId|day` keys whose solar 06:30 / 18:30 fallback was already logged. */
    private val solarFallbackNoted: MutableSet<String> =
        java.util.Collections.synchronizedSet(mutableSetOf<String>())

    /** Unique PendingIntent identity per rule: AlarmManager matches on request code + intent. */
    fun requestCode(ruleId: String): Int = ruleId.hashCode() and 0x7FFFFFFF

    /**
     * One rule as it is *actually* armed right now: the fire time stored for the
     * next alarm and the repeat interval, both in epoch millis (`at` is 0 for an
     * event-driven rule, which has no alarm at all).
     *
     * This is what `WallpaperModule.getScheduledRules` hands to JS so the Logs
     * screen can show the real native schedule instead of only what JS believes
     * it pushed.
     */
    data class ScheduledRule(
        val id: String,
        val at: Long,
        val interval: Long,
        /**
         * The image id the native runner applied last for this rule, or "" when
         * it never applied one. This is the image the user is looking at right
         * now, and it is what the rotation continues *after*.
         */
        val lastAppliedId: String = ""
    )

    /** Every persisted rule with its armed fire time, in a stable order. */
    fun scheduledRules(context: Context): List<ScheduledRule> {
        val appContext = context.applicationContext
        val prefs = store(appContext)
        return readRuleIds(prefs).sorted().mapNotNull { ruleId ->
            val config = readConfig(appContext, ruleId) ?: return@mapNotNull null
            if (isEventDriven(config)) return@mapNotNull null
            val at = prefs.getLong(nextKey(ruleId), 0L)
            ScheduledRule(
                id = ruleId,
                at = at,
                interval = readIntervalMs(appContext, ruleId),
                lastAppliedId = readLastAppliedId(appContext, ruleId, screenScope(config))
            )
        }
    }

    /** Same data as [scheduledRules], as the JSON array a debug bridge returns. */
    fun scheduledRulesJson(context: Context): String {
        val array = JSONArray()
        scheduledRules(context).forEach { rule ->
            array.put(
                JSONObject()
                    .put("id", rule.id)
                    .put("at", rule.at)
                    .put("interval", rule.interval)
                    .put("lastAppliedId", rule.lastAppliedId)
            )
        }
        return array.toString()
    }

    /**
     * One persisted rule as the native debug surface sees it: the trigger kind,
     * the stored fire time, the repeat interval and whether the scheduler still
     * considers it active.
     *
     * Unlike [ScheduledRule] this also lists broadcast / polled rules. A
     * `screen` / `unlock` rule has no clock time at all, so `nextAt` is 0 — the
     * honest answer to "when will this run" for a broadcast — while a `battery` /
     * `wifi` rule carries its next service-tick sample time, because that is
     * when the engine really evaluates it. They are all reported so the app can
     * show that every trigger kind is scheduled, just not all on the clock.
     */
    data class RuleReport(
        val id: String,
        val trigger: String,
        val nextAt: Long,
        val intervalMinutes: Long,
        val active: Boolean,
        /**
         * The image id the runner applied last for this rule ("" when it never
         * applied one, or when the persisted payload predates the field). This
         * is what `getScheduledRules` exposes so the UI can show what is on the
         * wallpaper right now.
         */
        val lastAppliedId: String = ""
    )

    /**
     * Every rule the scheduler has persisted, read straight from the
     * `wallflow_rules` SharedPreferences — never from an in-memory copy — so the
     * answer survives a process restart and describes what will really fire.
     *
     * This is what `WallpaperModule.getScheduledRules` hands to JS. An empty
     * list is a valid, common answer (no rule was ever pushed, or the user
     * disabled every rule and [cancelAllExcept] removed them).
     */
    fun ruleReports(context: Context): List<RuleReport> {
        val appContext = context.applicationContext
        val prefs = store(appContext)
        return readRuleIds(prefs).sorted().map { ruleId ->
            val config = readConfig(appContext, ruleId)
            val screen = if (config == null) SCREEN_BOTH else screenScope(config)
            RuleReport(
                id = ruleId,
                trigger = config?.optString("trigger", "")?.ifEmpty { "unknown" } ?: "unknown",
                nextAt = prefs.getLong(nextKey(ruleId), 0L),
                intervalMinutes = readIntervalMs(appContext, ruleId) / MINUTE_MS,
                // A rule is present in the prefs only while it is wanted:
                // syncRules persists the active set and cancelAllExcept drops
                // everything else, so presence *is* the active flag.
                active = config != null,
                lastAppliedId = readLastAppliedId(appContext, ruleId, screen)
            )
        }
    }

    /**
     * The first persisted **active** rule of *any* trigger kind.
     *
     * `scheduleTestAlarm` fires this one, so the test path goes through
     * [RuleRunner] exactly like a real occurrence — whatever trigger the user
     * configured. Event-driven rules are included on purpose: a `screen` /
     * `unlock` / `battery` / `wifi` rule has no alarm of its own, and its test is
     * exactly what proves the pipeline without waiting for a broadcast or a
     * service-tick sample.
     *
     * A rule counts as active while its payload is persisted: `syncRules` writes
     * the enabled set and [cancelAllExcept] drops everything else, so presence
     * *is* the active flag. Returns null when no rule is persisted at all, which
     * is what the UI reports as "没有启用的规则".
     */
    fun firstActiveRule(context: Context): String? {
        val appContext = context.applicationContext
        return readRuleIds(store(appContext)).sorted().firstOrNull { ruleId ->
            readConfig(appContext, ruleId) != null
        }
    }

    /**
     * Arm a one-shot **test** alarm for [ruleId] [delayMs] from now.
     *
     * It is a normal [ACTION_FIRE] occurrence — same receiver, same PendingIntent
     * shape, same [RuleRunner] path — so the whole pipeline (alarm → claim →
     * gate → decode → `setBitmap` → schedule the next occurrence) runs exactly as
     * it would in the field. The only difference is a one-shot gate bypass
     * ([consumeGateBypass]), which lets the attempt run even when the rule's own
     * trigger would reject a clock delivery: an interval rule fires without
     * waiting out its interval, and an event-driven rule (`screen` / `unlock` /
     * `battery` / `wifi`) applies once from this alarm instead of waiting for its
     * broadcast / service tick.
     *
     * Arming replaces the rule's pending primary alarm (same PendingIntent
     * identity). That is deliberate: the test fire applies the rule and
     * [RuleRunner] re-arms the real next occurrence from inside the attempt.
     * Returns true when AlarmManager accepted the alarm.
     */
    fun armTestAlarm(context: Context, ruleId: String, delayMs: Long): Boolean {
        if (ruleId.isEmpty()) return false
        val appContext = context.applicationContext
        val manager = appContext.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
        if (manager == null) {
            Log.e(TAG, "AlarmManager unavailable for the test alarm of $ruleId")
            return false
        }

        val delay = delayMs.coerceIn(0L, MAX_TEST_DELAY_MS)
        val fireAt = System.currentTimeMillis() + delay
        val trigger = readConfig(appContext, ruleId)
            ?.optString("trigger", "")
            ?.ifEmpty { "unknown" }
            ?: "unknown"
        // Drop whatever the rule had armed so the test is the only delivery and
        // no old backstop can claim its occurrence first.
        cancelAlarms(appContext, ruleId)
        // The bypass is valid until the test alarm is due plus a grace window, so
        // an alarm the OS drops cannot leave the gate open forever.
        armGateBypass(appContext, ruleId, fireAt + TEST_BYPASS_GRACE_MS)

        val pending = pendingIntent(appContext, ruleId, ACTION_FIRE, fireAt)
        if (pending == null) {
            Log.e(TAG, "could not create the test PendingIntent for $ruleId")
            return false
        }

        return try {
            if (canScheduleExact(manager)) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, fireAt, pending)
                } else {
                    manager.setExact(AlarmManager.RTC_WAKEUP, fireAt, pending)
                }
            } else {
                manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, fireAt, pending)
            }
            Log.i(
                TAG,
                "test alarm for $ruleId ($trigger) armed at $fireAt " +
                    "(${delay}ms, gate bypassed)"
            )
            RuleRunner.record(
                "test=alarm rule=$ruleId trigger=$trigger result=armed " +
                    "detail=${delay}ms-gate-bypassed"
            )
            true
        } catch (error: Exception) {
            Log.e(TAG, "could not arm the test alarm for $ruleId", error)
            RuleRunner.record(
                "test=alarm rule=$ruleId trigger=$trigger result=failed " +
                    "detail=${describe(error).take(DETAIL_LIMIT)}"
            )
            false
        }
    }

    /**
     * Open the gate of the next delivery of [ruleId] until [expiresAt].
     * Synchronous, so the alarm can never fire before the flag is stored.
     */
    private fun armGateBypass(context: Context, ruleId: String, expiresAt: Long) {
        store(context).edit().putLong(gateBypassKey(ruleId), expiresAt).commit()
    }

    /**
     * One-shot read of the test gate bypass: true when a test alarm armed it and
     * its window has not expired. The flag is cleared by this call either way,
     * so it can never bypass more than one delivery.
     */
    fun consumeGateBypass(context: Context, ruleId: String): Boolean = try {
        val prefs = store(context)
        val expiresAt = prefs.getLong(gateBypassKey(ruleId), 0L)
        if (expiresAt <= 0L) {
            false
        } else {
            prefs.edit().remove(gateBypassKey(ruleId)).commit()
            System.currentTimeMillis() <= expiresAt
        }
    } catch (error: Exception) {
        Log.e(TAG, "could not read the test gate bypass of $ruleId", error)
        false
    }

    /**
     * Log what is really armed: `scheduled N rules, next at …`.
     *
     * This is the verification hook for the "automation only works while the
     * app is open" class of bug: when [WallpaperModule.syncRules] pushes an
     * empty (or partially built) payload this line says `scheduled 0 rules`, so
     * a JS push that never happened is visible in logcat next to the JS side's
     * own `WallflowRule` line. It is called from every path that changes the
     * schedule: `syncRules` (through [cancelAllExcept]), app start, foreground,
     * boot restore and the service tick.
     */
    fun logScheduleSummary(context: Context) {
        verifyReceiver(context)
        val rules = scheduledRules(context)
        val next = rules.map { it.at }.filter { it > 0L }.minOrNull() ?: 0L
        val nextText = timeText(next)
        val soonest = rules.filter { it.at == next }.map { it.id }.firstOrNull()
        val detail = if (soonest.isNullOrEmpty()) "" else " ($soonest)"
        Log.i(TAG, "scheduled ${rules.size} rules, next at $nextText$detail")
        RuleRunner.record(
            "scheduled=${rules.size} next=$nextText detail=alarmManager service=${WallflowService.isRunning()}"
        )
        // The self-check report: one line per persisted rule, naming its trigger
        // and either when it is next due **or** why it cannot run right now.
        // This is what makes every trigger kind answer "would I fire, and if
        // not, what is missing" instead of disappearing from the diagnostics.
        selfCheckReport(context).forEach { line -> RuleRunner.record(line) }
    }

    /**
     * The self-check report: one `self-check` line per persisted rule.
     *
     * Every one of the eight triggers is described in the same shape —
     * `rule=<id> trigger=<kind> next=<time|event> detail=<why>` — so the
     * diagnostics log can answer, for each rule:
     *
     *   - `interval` / `daily` / `weekday` — the stored fire time and the slot,
     *   - `sunrise` — the computed (or fallback) next sunrise / sunset, and
     *     whether real coordinates were available,
     *   - `battery` — the live level, the configured threshold and the latch
     *     state (or why the level could not be read),
     *   - `wifi` — the current / target SSID and the latch state (or the exact
     *     reason the SSID cannot be read, e.g. a missing location grant),
     *   - `screen` / `unlock` — that they are broadcast driven, with the action
     *     the receiver has to deliver.
     *
     * Read-only: it never fires a rule and never touches a latch.
     */
    fun selfCheckReport(context: Context): List<String> {
        val appContext = context.applicationContext
        val prefs = store(appContext)
        val now = System.currentTimeMillis()
        return readRuleIds(prefs).sorted().map { ruleId ->
            val config = readConfig(appContext, ruleId)
            if (config == null) {
                return@map "self-check rule=$ruleId trigger=unknown next=none " +
                    "detail=no persisted config; the rule will be dropped"
            }
            val trigger = config.optString("trigger", "interval")
            val stored = prefs.getLong(nextKey(ruleId), 0L)
            val next = when {
                isBroadcastDriven(config) -> "event"
                stored > 0L -> timeText(stored)
                else -> "none"
            }
            val detail = when (trigger) {
                "interval" -> {
                    val minutes = readIntervalMs(appContext, ruleId) / MINUTE_MS
                    val last = readLastFireAt(appContext, ruleId)
                    "interval=${minutes}min lastFireAt=${timeText(last)}"
                }
                "daily" ->
                    "clock=${config.optString("at", "").ifEmpty { "08:00" }} " +
                        "slot=${clockSlotFor(config, if (stored > 0L) stored else now)}"
                "weekday" ->
                    "days=${readDays(config).sorted()} " +
                        "clock=${config.optString("at", "").ifEmpty { "08:00" }}"
                "sunrise" -> solarSelfCheck(config, now)
                "battery" -> batterySelfCheck(appContext, ruleId, config)
                "wifi" -> wifiSelfCheck(appContext, ruleId, config)
                "screen" -> "event=ACTION_SCREEN_OFF (ScreenOnReceiver); no clock time"
                "unlock" -> "event=ACTION_USER_PRESENT (ScreenOnReceiver); no clock time"
                else -> "unknown trigger; no evaluator can run it"
            }
            "self-check rule=$ruleId trigger=$trigger next=$next detail=${detail.take(DETAIL_LIMIT)}"
        }
    }

    /**
     * One-shot runtime check that [RuleAlarmReceiver] is really there.
     *
     * This is the other half of "the alarm never fires": an alarm whose broadcast
     * cannot be resolved (the receiver was removed, disabled with
     * `android:enabled="false"`, or the manifest edit did not make it into the
     * build) is dropped by the OS without any error at the alarm site. Checking
     * the merged manifest once per process turns that silent failure into a loud
     * `WallflowRule` line. `MATCH_DISABLED_COMPONENTS` is what lets the check see
     * a *disabled* declaration instead of confusing it with a missing one.
     *
     * The receiver is declared `android:exported="false"`, which is correct here:
     * the broadcast is delivered through a PendingIntent this app created, so it
     * is sent under this app's own identity and needs no export — and no
     * package-visibility (`<queries>`) rule can hide a component of the app
     * itself.
     */
    private fun verifyReceiver(context: Context) {
        if (receiverVerified) return
        receiverVerified = true

        val appContext = context.applicationContext
        try {
            val info = appContext.packageManager.getReceiverInfo(
                ComponentName(appContext, RuleAlarmReceiver::class.java),
                PackageManager.MATCH_DISABLED_COMPONENTS
            )
            val enabled = info.enabled && info.applicationInfo?.enabled != false
            if (enabled) {
                Log.i(TAG, "receiver RuleAlarmReceiver declared and enabled")
            } else {
                Log.e(TAG, "receiver RuleAlarmReceiver is DISABLED; alarms will never fire")
            }
        } catch (error: Exception) {
            Log.e(
                TAG,
                "receiver RuleAlarmReceiver is missing from the manifest; alarms will never fire",
                error
            )
        }
    }

    /** A fire time that reads both as a local clock time and as epoch millis. */
    private fun timeText(at: Long): String {
        if (at <= 0L) return "none"
        return try {
            "${SimpleDateFormat("MM-dd HH:mm:ss", Locale.US).format(Date(at))}/$at"
        } catch (error: Throwable) {
            at.toString()
        }
    }

    /** Whether any rule is persisted, i.e. whether the keep-alive service should run. */
    fun hasActiveRules(context: Context): Boolean =
        readRuleIds(store(context)).isNotEmpty()

    /**
     * Every persisted rule payload, keyed by rule id, in a stable order.
     *
     * [ScreenOnReceiver] walks this to find the rules whose trigger matches a
     * screen-on / unlock broadcast. One broken payload is skipped instead of
     * hiding the others.
     */
    fun readConfigs(context: Context): Map<String, JSONObject> {
        val appContext = context.applicationContext
        val configs = LinkedHashMap<String, JSONObject>()
        readRuleIds(store(appContext)).sorted().forEach { ruleId ->
            readConfig(appContext, ruleId)?.let { config -> configs[ruleId] = config }
        }
        return configs
    }

    /**
     * Persist [configJson] and arm (or re-arm) [ruleId] for [triggerAtMillis].
     *
     * Re-syncing an unchanged rule keeps the already stored next fire time, so
     * editing a wallpaper in the app does not push the alarm back by a whole
     * interval. A rule whose timing really changed picks up the new trigger.
     */
    fun schedule(
        context: Context,
        ruleId: String,
        triggerAtMillis: Long,
        intervalMillis: Long,
        configJson: String
    ) {
        if (ruleId.isEmpty()) return

        val appContext = context.applicationContext
        val prefs = store(appContext)
        val now = System.currentTimeMillis()
        val interval = if (intervalMillis > 0L) intervalMillis else 0L

        val incoming = runCatching { JSONObject(configJson) }.getOrNull()
        if (incoming == null) {
            Log.e(TAG, "rule $ruleId: config is not valid JSON")
            return
        }

        val previous = prefs.getString(configKey(ruleId), null)
            ?.let { raw -> runCatching { JSONObject(raw) }.getOrNull() }
        val previousNext = prefs.getLong(nextKey(ruleId), 0L)
        val previousInterval = prefs.getLong(intervalKey(ruleId), 0L)
        // An unchanged rule keeps the fire time it already has — *including* an
        // overdue one. The JS push computes `triggerAt` from "now", so replacing
        // an overdue time here would silently swallow the occurrence the service
        // tick (or the alarm) is about to catch up on.
        val keepStoredTrigger = previousNext > 0L &&
            previousInterval == interval &&
            previous != null &&
            sameTiming(previous, incoming)
        // A rule whose timing really changed starts a fresh schedule: forget the
        // fire that belonged to the old one, otherwise moving "08:00" to "20:00"
        // would be held back by the interval gate of the previous schedule.
        val timingChanged = previous != null && !sameTiming(previous, incoming)

        // A broadcast rule (`screen` / `unlock`) has no fire time of its own: its
        // receiver applies it, so it is persisted without a "next" time. A
        // polled rule (`battery` / `wifi`) has no alarm either, but it does have a
        // real next sample time the 15 s tick reads, so the report can say when
        // it will be evaluated next.
        val broadcast = isBroadcastDriven(incoming)
        val polled = isPolled(incoming)
        val sunrise = incoming.optString("trigger", "") == "sunrise"
        val eventDriven = broadcast || polled
        var next = when {
            broadcast -> 0L
            polled -> if (keepStoredTrigger && previousNext > 0L) previousNext else now + POLL_INTERVAL_MS
            // A solar time depends on the date / timezone, so it is re-computed on
            // every sync instead of holding a time that may have moved (travel,
            // DST, a new latitude in the settings).
            sunrise -> nextFireAt(appContext, ruleId, incoming, now)
            keepStoredTrigger -> previousNext
            else -> triggerAtMillis
        }
        // Only a genuinely new / changed rule is rolled forward. A kept overdue
        // time stays overdue on purpose: the next service tick applies it once
        // and then computes the slot after it from now.
        if (!eventDriven && next <= now && !keepStoredTrigger) {
            next = if (interval > 0L) now + interval else now + DEFAULT_DELAY_MS
        }

        val ids = readRuleIds(prefs).toMutableSet()
        ids.add(ruleId)
        val editor = prefs.edit()
            .putString(configKey(ruleId), incoming.toString())
            .putLong(nextKey(ruleId), next)
            .putLong(intervalKey(ruleId), interval)
            .putStringSet(KEY_RULE_IDS, ids)
        if (timingChanged) {
            // A new schedule starts from a clean slate: neither the interval gate
            // nor the previous slot may hold the first fire of the new timing back.
            editor.remove(firedKey(ruleId))
            editor.remove(firedSlotKey(ruleId))
            // A new threshold / SSID / solar event must be able to fire again:
            // the latches belong to the old configuration.
            editor.remove(batteryLatchedKey(ruleId))
            editor.remove(wifiLastSsidKey(ruleId))
            editor.remove(selfCheckKey(ruleId))
        }
        editor.apply()

        // The rotation cursor is *not* part of that payload and is never
        // overwritten here: JS only rewrites the list / timing, the native runner
        // owns where the rotation stands. The only thing a sync does to it is
        // re-align it with the new ids (see [syncRotation]) — neither a
        // cancel + re-add around an app start nor a reordered list may send the
        // rotation back to the first image.
        syncRotation(appContext, ruleId, previous, incoming)

        if (broadcast) {
            // Drop an alarm left over from a previous shape of this rule and
            // leave it to the receiver; the service still starts because the
            // rule is persisted, which keeps the dynamic registration alive.
            cancelAlarms(appContext, ruleId)
            syncService(appContext)
            Log.i(
                TAG,
                "rule $ruleId is broadcast driven (${incoming.optString("trigger")}); no alarm armed"
            )
            return
        }
        if (polled) {
            // The service tick evaluates this rule every POLL_INTERVAL_MS; an
            // alarm would only wake the device for a value it can sample itself.
            cancelAlarms(appContext, ruleId)
            syncService(appContext)
            Log.i(
                TAG,
                "rule $ruleId is polled by the service tick ($POLL_INTERVAL_MS ms); next $next"
            )
            return
        }

        arm(appContext, ruleId, next)
        // Called from the UI (syncRules) as soon as a rule exists: this is where
        // the keep-alive service starts, so a later swipe away keeps the process.
        syncService(appContext)
        Log.i(TAG, "rule $ruleId armed for $next (interval ${interval / MINUTE_MS} min)")
    }

    /**
     * Cancel the alarm and forget everything the *schedule* persisted for [ruleId].
     *
     * The **rotation state is deliberately kept**. `syncRules` cancels every rule
     * that is missing from a push, and the JS store pushes once with its
     * still-empty state before it finishes hydrating: that cancels and then
     * re-adds every rule on each app start. If the cursor went with the rule, the
     * next switch after a force-stop would restart at the first image — the exact
     * bug this separation exists to prevent. A genuinely deleted rule therefore
     * leaves its cursor behind, and a rule re-created with the same id continues
     * where it stopped instead of jumping back to index 0.
     */
    fun cancel(context: Context, ruleId: String) {
        val appContext = context.applicationContext
        cancelAlarms(appContext, ruleId)

        val prefs = store(appContext)
        val ids = readRuleIds(prefs).toMutableSet()
        ids.remove(ruleId)
        prefs.edit()
            .remove(configKey(ruleId))
            .remove(nextKey(ruleId))
            .remove(intervalKey(ruleId))
            .remove(handledKey(ruleId))
            .remove(firedKey(ruleId))
            .remove(firedSlotKey(ruleId))
            .remove(errorKey(ruleId))
            .remove(errorAtKey(ruleId))
            .remove(gateBypassKey(ruleId))
            .remove(batteryLatchedKey(ruleId))
            .remove(wifiLastSsidKey(ruleId))
            .remove(selfCheckKey(ruleId))
            .putStringSet(KEY_RULE_IDS, ids)
            .apply()
        Log.i(TAG, "rule $ruleId cancelled (rotation state kept in $ROTATION_PREFS_NAME)")
        syncService(appContext)
    }

    /**
     * Drops rules the JS store no longer knows about (deleted / disabled / unsupported).
     *
     * [WallpaperModule.syncRules] calls this as the tail of every push, which is
     * why the "what is really armed now" line is logged here: it is the one
     * place that runs exactly once per JS `syncRules` call, after every rule of
     * the payload was persisted and armed.
     */
    fun cancelAllExcept(context: Context, keep: Set<String>) {
        val appContext = context.applicationContext
        readRuleIds(store(appContext)).filterNot { keep.contains(it) }.forEach { ruleId ->
            cancel(appContext, ruleId)
        }
        syncService(appContext)
        logScheduleSummary(appContext)
    }

    /** The persisted payload of one rule, or null when it is no longer scheduled. */
    fun readConfig(context: Context, ruleId: String): JSONObject? {
        val raw = store(context).getString(configKey(ruleId), null) ?: return null
        return runCatching { JSONObject(raw) }.getOrNull()
    }

    /**
     * Boot / package-replaced entry point: alarms do not survive a reboot or an
     * app update, so every rule still in SharedPreferences gets a new alarm.
     *
     * An overdue stored time is kept (and armed as-is) on purpose: the service
     * started at the end applies it once through its catch-up tick, then computes
     * the slot after it from now — a missed occurrence is not silently skipped,
     * and a backlog is never replayed. Only a rule with no stored time at all is
     * placed from its config.
     */
    fun reschedulePersisted(context: Context) {
        val appContext = context.applicationContext
        val prefs = store(appContext)
        val now = System.currentTimeMillis()

        readRuleIds(prefs).forEach { ruleId ->
            try {
                val config = readConfig(appContext, ruleId)
                if (config == null) {
                    Log.e(TAG, "restore: rule $ruleId has no config; dropping")
                    cancel(appContext, ruleId)
                    return@forEach
                }
                if (isBroadcastDriven(config)) {
                    // Nothing to re-arm: the broadcast receiver owns this rule.
                    // It stays listed (so the keep-alive service starts and the
                    // dynamic screen-off registration exists) with no next time.
                    cancelAlarms(appContext, ruleId)
                    prefs.edit().putLong(nextKey(ruleId), 0L).apply()
                    Log.i(TAG, "restore: rule $ruleId is broadcast driven; left to its receiver")
                    return@forEach
                }
                if (isPolled(config)) {
                    // No alarm either: the service tick samples it. Give it a
                    // fresh sample time so the first tick after boot evaluates
                    // it, and drop any stale alarm from an earlier build.
                    cancelAlarms(appContext, ruleId)
                    storeNext(appContext, ruleId, now + POLL_INTERVAL_MS)
                    Log.i(TAG, "restore: rule $ruleId is polled by the service tick")
                    return@forEach
                }
                val storedNext = prefs.getLong(nextKey(ruleId), 0L)
                val next = if (storedNext > 0L) {
                    storedNext
                } else {
                    nextFireAt(appContext, ruleId, config, now)
                }
                if (next <= 0L) {
                    Log.e(TAG, "restore: rule $ruleId has no next fire time")
                    return@forEach
                }
                storeNext(appContext, ruleId, next)
                arm(appContext, ruleId, next)
                Log.i(TAG, "restore: rule $ruleId re-armed for $next")
            } catch (error: Throwable) {
                Log.e(TAG, "restore: could not reschedule $ruleId", error)
            }
        }
        // The service is the schedule owner now: starting it after boot is what
        // makes the rules live again without the UI ever being opened.
        WallflowService.ensureRunning(appContext)
        logScheduleSummary(appContext)
    }

    /**
     * App-start repair, called from [MainApplication.onCreate].
     *
     * The JS side pushes the rule set on every start too, but it can only do
     * that once React Native is up — and a process that was killed (or an app
     * that was force-stopped, which drops every alarm) needs the keeper back
     * *before* that. So this does three things, in order:
     *
     *  1. [WallflowService.ensureRunning] starts the 15 s schedule owner as soon
     *     as at least one rule is persisted (this is the
     *     `MainApplication.onCreate` half of "the service must own the schedule");
     *  2. [runServiceTick] applies a due occurrence the alarm did not deliver
     *     while nothing was alive, and advances it to the next slot from now;
     *  3. every remaining rule is re-armed, which is idempotent and replaces
     *     whatever the OS dropped.
     *
     * This is the difference between "the schedule works only while the app is
     * open" and "the schedule is restored before the UI is even drawn".
     */
    fun onAppStart(context: Context) {
        val appContext = context.applicationContext
        WallflowService.ensureRunning(appContext)
        try {
            runServiceTick(appContext, "app-start")
        } catch (error: Throwable) {
            Log.e(TAG, "app start: could not run the catch-up tick", error)
        }
        try {
            rearmAll(appContext)
        } catch (error: Throwable) {
            Log.e(TAG, "app start: could not re-arm the persisted rules", error)
        }
        logScheduleSummary(appContext)
    }

    /**
     * Foreground repair, called from [MainActivity.onCreate] / [onStart].
     *
     * A foreground visit is the one moment Android is guaranteed to let the
     * foreground service start (API 31+ refuses a background start), so this is
     * where the keeper is (re)started, where a due occurrence is applied and
     * where an alarm the OS dropped while the app was dead is re-armed.
     */
    fun onAppForeground(context: Context) {
        val appContext = context.applicationContext
        WallflowService.ensureRunning(appContext)
        try {
            runServiceTick(appContext, "foreground")
            rearmMissingAlarms(appContext)
        } catch (error: Throwable) {
            Log.e(TAG, "foreground: could not repair the schedule", error)
        }
        logScheduleSummary(appContext)
    }

    /**
     * Re-arm **every** persisted clock rule for its stored (future) fire time.
     *
     * Unconditional on purpose: this is the repair for alarms Android dropped
     * without telling anyone (force-stop, an OEM cleaner, a revoke of the exact
     * alarm grant). Re-arming an occurrence that is still armed just replaces it
     * with the same time, so the call is idempotent. Returns how many rules were
     * armed.
     */
    private fun rearmAll(context: Context): Int {
        val appContext = context.applicationContext
        val prefs = store(appContext)
        val now = System.currentTimeMillis()
        var armed = 0
        readRuleIds(prefs).sorted().forEach { ruleId ->
            try {
                val config = readConfig(appContext, ruleId) ?: return@forEach
                if (isBroadcastDriven(config)) return@forEach
                if (isPolled(config)) {
                    // Polled rules have no alarm: only make sure the tick has a
                    // sample time, and never leave a stale alarm behind.
                    cancelAlarms(appContext, ruleId)
                    val stored = prefs.getLong(nextKey(ruleId), 0L)
                    if (stored <= now) storeNext(appContext, ruleId, now + POLL_INTERVAL_MS)
                    return@forEach
                }
                val stored = prefs.getLong(nextKey(ruleId), 0L)
                val next = if (stored > now) stored else nextFireAt(appContext, ruleId, config, now)
                if (next <= 0L) return@forEach
                if (next != stored) storeNext(appContext, ruleId, next)
                arm(appContext, ruleId, next)
                armed += 1
            } catch (error: Throwable) {
                Log.e(TAG, "could not re-arm $ruleId", error)
            }
        }
        if (armed > 0) Log.i(TAG, "re-armed $armed persisted rule(s)")
        return armed
    }

    /**
     * Re-arm every clock rule that has **no** PendingIntent left, using its
     * stored fire time (or the next wall-clock time when that one already
     * passed). An alarm that is still pending is left untouched, so the service
     * tick or a retry that is about to fire is never disturbed.
     *
     * Returns how many alarms were re-armed.
     */
    fun rearmMissingAlarms(context: Context): Int {
        val appContext = context.applicationContext
        val prefs = store(appContext)
        val now = System.currentTimeMillis()
        var armed = 0
        readRuleIds(prefs).forEach { ruleId ->
            try {
                val config = readConfig(appContext, ruleId) ?: return@forEach
                if (isBroadcastDriven(config)) return@forEach
                if (isPolled(config)) {
                    // No alarm to repair: make sure the next sample is in the
                    // future so the tick evaluates it on schedule.
                    val stored = prefs.getLong(nextKey(ruleId), 0L)
                    if (stored <= now) storeNext(appContext, ruleId, now + POLL_INTERVAL_MS)
                    return@forEach
                }
                if (hasPendingAlarm(appContext, ruleId)) return@forEach
                val stored = prefs.getLong(nextKey(ruleId), 0L)
                val next = if (stored > now) stored else nextFireAt(appContext, ruleId, config, now)
                if (next <= 0L) return@forEach
                storeNext(appContext, ruleId, next)
                arm(appContext, ruleId, next)
                armed += 1
                Log.i(TAG, "re-armed missing alarm for $ruleId at $next")
            } catch (error: Throwable) {
                Log.e(TAG, "could not re-arm a missing alarm for $ruleId", error)
            }
        }
        if (armed > 0) Log.i(TAG, "re-armed $armed missing rule alarm(s)")
        return armed
    }

    /**
     * Whether an alarm PendingIntent for [ruleId] still exists.
     *
     * `FLAG_NO_CREATE` never creates one, so a non-null result means the
     * PendingIntent object is alive. It is a conservative test — a PendingIntent
     * whose alarm already fired can still exist, and a cancelled alarm leaves
     * the object behind — but it never *prevents* a needed re-arm.
     */
    private fun hasPendingAlarm(context: Context, ruleId: String): Boolean = try {
        PendingIntent.getBroadcast(
            context,
            requestCode(ruleId),
            fireIntent(context, ruleId, ACTION_FIRE, 0L),
            PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE
        ) != null
    } catch (error: Throwable) {
        Log.e(TAG, "could not read the pending alarm of $ruleId", error)
        false
    }

    /**
     * One service tick: the schedule owner of the whole engine.
     *
     * [WallflowService] calls this every 15 s (and immediately after every
     * start, so an alarm that restarted the process applies its rule at once).
     * Every persisted rule is routed by its trigger kind:
     *
     *  - `interval` / `daily` / `weekday` / `sunrise` — an alarm-driven clock
     *    rule. When its stored next fire time is at or before `now` it is fired
     *    **once** through [RuleRunner.applyRule]; its next occurrence is
     *    computed from *now* and persisted (and armed) before the apply is
     *    handed off. That is the catch-up rule: a rule that was due an hour ago
     *    applies one wallpaper, never a backlog of missed slots, and two ticks
     *    can never fire the same rule twice.
     *  - `battery` / `wifi` — sampled **here**, in the service tick. The
     *    evaluation reads the live device state ([evaluatePolled]) and the apply
     *    happens at most once per threshold crossing / connection; the next
     *    sample time is stored one tick ahead.
     *  - `screen` / `unlock` — broadcast driven, so the receiver applies them.
     *    They are still counted here so the self-check report shows them.
     *
     * A rule that is still in the future is left strictly alone, so the tick
     * never disturbs a pending alarm or retry.
     *
     * Every tick writes one `step=tick` decision line — plus one
     * `step=tick-due` / `step=tick-poll` line per rule it fires — to the
     * [RuleRunner] ring buffer the self-check screen reads, which is what proves
     * the loop is alive even while the app is in the background.
     *
     * Returns how many rules were due (clock fires + polled fires).
     */
    fun runServiceTick(context: Context, reason: String): Int {
        val appContext = context.applicationContext
        val prefs = store(appContext)
        val now = System.currentTimeMillis()
        val ids = readRuleIds(prefs).sorted()
        var checked = 0
        var due = 0
        var soonest = 0L

        ids.forEach { ruleId ->
            try {
                val config = readConfig(appContext, ruleId) ?: return@forEach
                val trigger = config.optString("trigger", "interval")

                // Broadcast rules have no clock occurrence of their own: the
                // receiver owns them. Keep `next` at 0 (that is the honest
                // "event driven" answer of the report) and make sure a stale
                // alarm from an earlier shape of the rule is gone.
                if (isBroadcastDriven(config)) {
                    checked += 1
                    if (prefs.getLong(nextKey(ruleId), 0L) != 0L) {
                        storeNext(appContext, ruleId, 0L)
                    }
                    return@forEach
                }

                val stored = prefs.getLong(nextKey(ruleId), 0L)
                if (stored <= 0L) {
                    // A clock / polled rule without a next time cannot fire:
                    // rebuild it from its config instead of leaving it dead.
                    val repaired = nextFireAt(appContext, ruleId, config, now)
                    if (repaired > 0L) {
                        storeNext(appContext, ruleId, repaired)
                        RuleRunner.record(
                            "rule=$ruleId source=service step=tick-repair next=${timeText(repaired)}"
                        )
                    } else {
                        RuleRunner.record(
                            "rule=$ruleId source=service step=tick-drop detail=no-next-time"
                        )
                        cancel(appContext, ruleId)
                    }
                    return@forEach
                }

                checked += 1
                if (stored > now) {
                    if (soonest == 0L || stored < soonest) soonest = stored
                    return@forEach
                }

                // Device-state triggers: sample now, fire only when the latch
                // says this is a new event. The next sample is stored before the
                // apply is handed to the worker, so a slow wallpaper write
                // cannot be decided twice.
                if (isPolled(config)) {
                    storeNext(appContext, ruleId, now + POLL_INTERVAL_MS)
                    val verdict = evaluatePolled(appContext, ruleId, config)
                    when (verdict) {
                        is PollVerdict.Fire -> {
                            due += 1
                            notePollChange(
                                appContext,
                                ruleId,
                                trigger,
                                "fire",
                                verdict.detail,
                                record = false
                            )
                            RuleRunner.record(
                                "rule=$ruleId trigger=$trigger source=service " +
                                    "step=tick-poll action=fire detail=${verdict.detail.take(DETAIL_LIMIT)}"
                            )
                            RuleRunner.applyRule(
                                context = appContext,
                                ruleId = ruleId,
                                source = RuleRunner.SOURCE_TICK,
                                occurrence = now
                            )
                        }
                        is PollVerdict.Wait ->
                            notePollChange(appContext, ruleId, trigger, "wait", verdict.detail)
                        is PollVerdict.Cannot ->
                            notePollChange(appContext, ruleId, trigger, "cannot", verdict.reason)
                    }
                    return@forEach
                }

                due += 1
                val overdue = now - stored
                val next = nextFireAt(appContext, ruleId, config, now)
                if (next <= 0L) {
                    RuleRunner.record(
                        "rule=$ruleId source=service step=tick-drop " +
                            "detail=no-repeat-interval occurrence=$stored"
                    )
                    cancel(appContext, ruleId)
                    return@forEach
                }

                // Catch-up, from now — never from the missed occurrence.
                storeNext(appContext, ruleId, next)
                arm(appContext, ruleId, next)
                RuleRunner.record(
                    "rule=$ruleId trigger=$trigger " +
                        "source=service step=tick-due overdue=${overdue}ms " +
                        "occurrence=$stored next=${timeText(next)} action=fire"
                )
                RuleRunner.applyRule(
                    context = appContext,
                    ruleId = ruleId,
                    source = RuleRunner.SOURCE_TICK,
                    occurrence = stored
                )
            } catch (error: Throwable) {
                RuleRunner.record(
                    "rule=$ruleId source=service step=tick-error detail=${describe(error)}"
                )
                Log.e(TAG, "tick failed for $ruleId", error)
            }
        }

        RuleRunner.record(
            "source=service step=tick reason=$reason checked=$checked due=$due " +
                "next=${timeText(soonest)}"
        )
        // Keep the per-trigger self-check report inside the ring buffer even
        // when no sync / app start happened for a while.
        recordPeriodicSelfCheck(appContext, now)
        if (due > 0) Log.i(TAG, "tick($reason): fired $due due rule(s)")
        return due
    }

    /** Re-record [selfCheckReport] at most once per [SELF_CHECK_INTERVAL_MS]. */
    private fun recordPeriodicSelfCheck(context: Context, now: Long) {
        val prefs = store(context)
        val last = prefs.getLong(KEY_SELF_CHECK_AT, 0L)
        if (last > 0L && now - last < SELF_CHECK_INTERVAL_MS) return
        prefs.edit().putLong(KEY_SELF_CHECK_AT, now).apply()
        selfCheckReport(context).forEach { line -> RuleRunner.record(line) }
    }

    /**
     * Arm a one-second restart of [WallflowService] through AlarmManager.
     *
     * [WallflowService.onTaskRemoved] calls this: the service is *not* stopped
     * when the task is swiped away, and this alarm is the belt-and-braces for an
     * OEM that kills the process right afterwards. The PendingIntent delivers
     * the start to the service directly (`getForegroundService`), so the service
     * posts its notification and runs one catch-up tick as soon as it is back.
     *
     * Returns true when AlarmManager accepted the alarm.
     */
    fun armServiceRestart(context: Context, delayMs: Long): Boolean {
        val appContext = context.applicationContext
        val manager = appContext.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
        if (manager == null) {
            Log.e(TAG, "AlarmManager unavailable for the service restart")
            return false
        }
        val at = System.currentTimeMillis() + delayMs.coerceAtLeast(0L)
        val intent = Intent(appContext, WallflowService::class.java)
            .setAction(WallflowService.ACTION_RESTART)
            .setData(Uri.parse("$DATA_SCHEME://service/restart"))
        val pending = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                PendingIntent.getForegroundService(
                    appContext,
                    SERVICE_RESTART_REQUEST,
                    intent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
            } else {
                PendingIntent.getService(
                    appContext,
                    SERVICE_RESTART_REQUEST,
                    intent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
            }
        } catch (error: Throwable) {
            Log.e(TAG, "could not create the service-restart PendingIntent", error)
            return false
        }

        return try {
            if (canScheduleExact(manager)) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pending)
                } else {
                    manager.setExact(AlarmManager.RTC_WAKEUP, at, pending)
                }
            } else {
                manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pending)
            }
            Log.i(TAG, "service restart armed for $at (${delayMs}ms)")
            true
        } catch (error: Exception) {
            Log.e(TAG, "could not arm the service restart", error)
            false
        }
    }

    /**
     * Store and arm the next occurrence of [ruleId], and return its fire time
     * (0 when the rule is broadcast driven, has no repeat interval, or was
     * cancelled).
     *
     * [RuleRunner] calls this after *every* attempt — success or failure — so an
     * alarm that fires can never lose the chain: the next occurrence is armed
     * from inside the rule engine itself instead of depending on the receiver.
     * A polled rule (battery / wifi) only stores its next sample time; its
     * evaluation stays in [runServiceTick] and it never gets an alarm.
     */
    fun scheduleNext(context: Context, ruleId: String): Long {
        val appContext = context.applicationContext
        val config = readConfig(appContext, ruleId)
        if (config == null) {
            Log.e(TAG, "rule $ruleId vanished before it could be rescheduled")
            cancel(appContext, ruleId)
            return 0L
        }
        if (isBroadcastDriven(config)) {
            // A screen / unlock rule has no repeat interval: a clock occurrence
            // reaching it is a stale alarm, not the end of the rule. Leave it
            // persisted for its receiver instead of cancelling it.
            Log.i(TAG, "rule $ruleId is broadcast driven; no next occurrence to arm")
            return 0L
        }

        val next = nextFireAt(appContext, ruleId, config, System.currentTimeMillis())
        if (next <= 0L) {
            Log.e(TAG, "rule $ruleId has no repeat interval; cancelling")
            cancel(appContext, ruleId)
            return 0L
        }
        storeNext(appContext, ruleId, next)
        if (!isPolled(config)) {
            arm(appContext, ruleId, next)
        }
        Log.i(TAG, "rule $ruleId next fire $next")
        return next
    }

    /**
     * Cheap chain repair used when the app comes back to the foreground: make
     * sure every clock / polled rule has some next occurrence, and return it.
     *
     * A future occurrence already stored is reused unchanged (the tick / winner
     * armed it); a stored occurrence that is due or past is replaced through
     * [scheduleNext], so a fired occurrence never leaves the rule without a next
     * one. The service tick ([runServiceTick]) is the primary path now; this is
     * the repair for a process that died between claiming an occurrence and
     * arming the next one.
     */
    fun ensureNext(context: Context, ruleId: String): Long {
        val appContext = context.applicationContext
        val config = readConfig(appContext, ruleId)
        if (config == null) {
            cancel(appContext, ruleId)
            return 0L
        }
        if (isBroadcastDriven(config)) return 0L

        val stored = store(appContext).getLong(nextKey(ruleId), 0L)
        if (stored > System.currentTimeMillis()) return stored
        return scheduleNext(appContext, ruleId)
    }

    /**
     * Arm the single doze retry of [occurrence] [delayMs] from now. Replaces any
     * retry still pending for the rule, so at most one retry is ever armed.
     * Returns false when AlarmManager refused it (the regular chain still runs).
     */
    fun armRetry(
        context: Context,
        ruleId: String,
        occurrence: Long,
        delayMs: Long = RETRY_DELAY_MS
    ): Boolean {
        val appContext = context.applicationContext
        val manager = appContext.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
        if (manager == null) {
            Log.e(TAG, "AlarmManager unavailable for the retry of $ruleId")
            return false
        }
        cancelAlarm(appContext, ruleId, ACTION_FIRE_RETRY)
        val pending = pendingIntent(appContext, ruleId, ACTION_FIRE_RETRY, occurrence) ?: return false
        val at = System.currentTimeMillis() + delayMs
        return try {
            if (canScheduleExact(manager)) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pending)
                } else {
                    manager.setExact(AlarmManager.RTC_WAKEUP, at, pending)
                }
            } else {
                manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pending)
            }
            Log.i(TAG, "rule $ruleId retry armed for $at (${delayMs}ms)")
            true
        } catch (error: Exception) {
            // A refused retry is not fatal: the regular chain was already armed.
            Log.e(TAG, "could not arm the retry for $ruleId", error)
            false
        }
    }

    // ------------------------------------------------------- fire bookkeeping

    /**
     * The last slot key [ruleId] applied a wallpaper for, or an empty string
     * when it never did.
     *
     * [RuleRunner] computes the key from the trigger — a minute bucket for
     * `interval`, `yyyy-MM-dd@HH:mm` for `daily` / `weekday`, the persisted wake
     * counter for `screen` / `unlock` — and skips an attempt whose key is
     * already stored here. That is what makes one occurrence apply exactly once
     * across the service tick, the primary alarm and its backstop.
     */
    fun readSlot(context: Context, ruleId: String): String =
        store(context).getString(firedSlotKey(ruleId), "").orEmpty()

    /**
     * Record that [ruleId] applied the wallpaper of [slot]. Written
     * synchronously: a crash right after must not let a duplicate delivery
     * replay the slot.
     */
    fun markSlotFired(context: Context, ruleId: String, slot: String) {
        if (slot.isEmpty()) return
        store(context).edit().putString(firedSlotKey(ruleId), slot).commit()
    }

    /**
     * The wake-up slot of a `screen` / `unlock` broadcast.
     *
     * The persisted counter advances once per wake-up and does **not** advance
     * inside [WAKE_DEBOUNCE_MS], so two deliveries of the same pulse (the static
     * receiver plus the dynamic one, an OEM repeating the broadcast) share one
     * slot key and only the first applies a wallpaper. It survives a process
     * restart because it lives in the rule store, not in memory.
     */
    fun claimWakeSlot(context: Context): Long {
        val prefs = store(context.applicationContext)
        val now = System.currentTimeMillis()
        val lastAt = prefs.getLong(KEY_WAKE_COUNTER_AT, 0L)
        val counter = prefs.getLong(KEY_WAKE_COUNTER, 0L)
        if (lastAt > 0L && now - lastAt < WAKE_DEBOUNCE_MS) return counter
        val next = counter + 1L
        prefs.edit()
            .putLong(KEY_WAKE_COUNTER, next)
            .putLong(KEY_WAKE_COUNTER_AT, now)
            .commit()
        return next
    }

    /** The interval the rule repeats on, in millis (0 when it never repeats). */
    fun readIntervalMs(context: Context, ruleId: String): Long {
        val appContext = context.applicationContext
        val stored = store(appContext).getLong(intervalKey(ruleId), 0L)
        if (stored > 0L) return stored
        val minutes = readConfig(appContext, ruleId)?.optLong("intervalMinutes", 0L) ?: 0L
        return if (minutes > 0L) minutes * MINUTE_MS else 0L
    }

    /** When [ruleId] last applied a wallpaper, or 0 when it never did. */
    fun readLastFireAt(context: Context, ruleId: String): Long =
        store(context).getLong(firedKey(ruleId), 0L)

    /**
     * Record a successful apply. Written synchronously: the interval gate of the
     * *next* delivery must already see it even if the process dies right after.
     */
    fun markFired(context: Context, ruleId: String, at: Long) {
        store(context).edit().putLong(firedKey(ruleId), at).commit()
    }

    /** Persist why the last attempt of [ruleId] failed, for the log / status UI. */
    fun recordError(context: Context, ruleId: String, message: String) {
        val text = message.trim().ifEmpty { "unknown error" }.take(MAX_ERROR_LENGTH)
        store(context).edit()
            .putString(errorKey(ruleId), text)
            .putLong(errorAtKey(ruleId), System.currentTimeMillis())
            .commit()
    }

    /** The failure text of the last attempt, or an empty string. */
    fun readLastError(context: Context, ruleId: String): String =
        store(context).getString(errorKey(ruleId), "").orEmpty()

    /** Drop the failure text once an attempt succeeded. */
    fun clearError(context: Context, ruleId: String) {
        store(context).edit()
            .remove(errorKey(ruleId))
            .remove(errorAtKey(ruleId))
            .apply()
    }

    /**
     * Marks [triggerAt] of [ruleId] as handled and reports whether the caller
     * should do the work.
     *
     * One occurrence can be represented by up to two alarms (exact + backstop,
     * or inexact + backstop) and every one of them carries the same
     * [EXTRA_TRIGGER_AT]. The first caller wins; a later alarm for the same
     * occurrence, or a stale alarm for an occurrence that has already been
     * replaced, sees its trigger at or below the stored one and does nothing.
     */
    fun claimTrigger(context: Context, ruleId: String, triggerAt: Long): Boolean {
        val prefs = store(context)
        val handled = prefs.getLong(handledKey(ruleId), 0L)
        if (triggerAt > 0L && triggerAt <= handled) return false
        if (triggerAt > handled) {
            // Synchronous: a crash right after this must not let the backstop of
            // the same occurrence apply a second wallpaper.
            prefs.edit().putLong(handledKey(ruleId), triggerAt).commit()
        }
        return true
    }

    /**
     * One planned rotation step: the index to show and the shuffle bag that is
     * left after it (null when the mode keeps no bag).
     *
     * [peekIndex] only *proposes* it; [commitIndex] persists it. That split is
     * what keeps a failed apply from skipping an image: the cursor moves only
     * after the wallpaper was written.
     */
    data class RotationPick(val index: Int, val bag: String?)

    /**
     * A planned step plus whether it closed the loop, i.e. whether the rotation
     * went back to the first image of the list. Reported as `loop=wrapped` — the
     * regression check for "the sequence stops on the last image".
     */
    private class RotationStep(val pick: RotationPick, val wrapped: Boolean)

    /**
     * [cursor] as an index of a list of [size] images, or [NO_CURSOR].
     *
     * Only a value that is **not** a valid index is touched. That is exactly the
     * "ended" state this engine must never keep: a stored `size` (or anything
     * above it) means the list ended — the old build's stop marker, or a cursor
     * left behind by a list that shrank — and names the position before the
     * first image (`size - 1`), so the next step wraps to 0. A valid cursor is
     * returned unchanged, so clamping never moves a running rotation. Mirrors
     * `advanceCursor()` in `src/store/ruleEngine.ts`.
     */
    fun normalizeCursor(cursor: Int, size: Int): Int {
        if (size <= 0) return NO_CURSOR
        if (cursor < NO_CURSOR) return NO_CURSOR
        return if (cursor >= size) size - 1 else cursor
    }

    /**
     * The sequence step after [cursor] in a list of [size] images:
     * `next = (index + 1) % size`.
     *
     * The modulo is what makes a rotation wrap to the first image and keep going
     * forever — also after a force-stop, because the cursor is persisted while
     * the wrap is not optional. [NO_CURSOR] (-1) starts at 0, and the legacy
     * `size` "ended" marker wraps to 0 as well instead of indexing outside the
     * list.
     */
    fun sequenceIndexAfter(cursor: Int, size: Int): Int {
        if (size <= 0) return NO_CURSOR
        val index = normalizeCursor(cursor, size)
        return (index + 1) % size
    }

    /**
     * Compute the next index for a rule's id list **without** persisting it.
     * `sequence` walks forward with a modulo, `random` avoids repeating,
     * `shuffle` deals a persisted bag of every image once per round and deals a
     * fresh round when it runs empty. Returns null for an empty list.
     *
     * [screen] is the surface the list drives ([SCREEN_LOCK], [SCREEN_HOME] or
     * [SCREEN_BOTH]); the cursor is stored per rule *and* screen, so a rule that
     * drives both surfaces cannot mix up its lock and home rotation.
     *
     * Every call also writes one `step=cursor … cursor=n/size loop=…` line: the
     * persisted cursor is what a force-stop keeps, so the log is the field proof
     * that the rotation wrapped instead of ending.
     */
    fun peekIndex(
        context: Context,
        ruleId: String,
        size: Int,
        mode: String,
        screen: String = SCREEN_BOTH
    ): RotationPick? {
        if (size <= 0) return null
        val prefs = rotation(context)
        migrateLegacyRotation(context, prefs, ruleId)
        val stored = prefs.getInt(cursorKey(ruleId, screen), NO_CURSOR)
        val step = peekIndexAt(prefs, ruleId, screen, size, mode, stored) ?: return null
        // Regression check for "the rotation stops on the last image": every
        // planned step says where the cursor is (`cursor=n/size`) and, when the
        // step went back to the first image, `loop=wrapped`. `stored=` is added
        // only when a stale cursor had to be re-based — the state a force-stop
        // used to leave the rotation in.
        val rebased = if (stored != step.pick.index && stored >= size) " stored=$stored" else ""
        RuleRunner.record(
            "rule=$ruleId step=cursor screen=$screen mode=$mode " +
                "cursor=${step.pick.index}/$size " +
                "loop=${if (step.wrapped) "wrapped" else "advance"}" +
                rebased
        )
        return step.pick
    }

    /** [peekIndex] over an explicit rotation store; no Android beyond the prefs. */
    private fun peekIndexAt(
        prefs: SharedPreferences,
        ruleId: String,
        screen: String,
        size: Int,
        mode: String,
        storedCursor: Int
    ): RotationStep? {
        if (size <= 0) return null
        // Clamp only when the list actually shrank (or a legacy "ended" cursor is
        // still around): a valid cursor is never moved by a peek, and the cursor
        // is never left at `size`.
        val last = normalizeCursor(storedCursor, size)
        return when (mode) {
            "random" -> RotationStep(RotationPick(randomIndex(size, last), null), false)
            "shuffle" -> {
                // A bag of a longer list keeps only the indices that still exist;
                // an empty bag deals a fresh round, so a shuffle never stops after
                // the last image either. The deal itself is `index`, and the round
                // that starts from an empty bag is the loop that wrapped.
                val bag = readBag(prefs, bagKey(ruleId, screen))
                    .filter { it in 0 until size }
                    .toMutableList()
                val freshRound = bag.isEmpty()
                if (freshRound) {
                    var fresh = (0 until size).filter { it != last }.toMutableList()
                    if (fresh.isEmpty()) fresh = (0 until size).toMutableList()
                    fresh.shuffle()
                    bag.addAll(fresh)
                }
                val index = bag.removeAt(0)
                RotationStep(
                    RotationPick(index, bag.joinToString(separator = ",")),
                    wrapped = (freshRound && last != NO_CURSOR) ||
                        (index == 0 && last == size - 1)
                )
            }
            else -> {
                // sequence: next = (index + 1) % size — never an out-of-range
                // index, never "ended". This is the one wrap both the tick and
                // the screen path go through.
                val index = sequenceIndexAfter(last, size)
                RotationStep(
                    RotationPick(index, null),
                    wrapped = index == 0 && last == size - 1
                )
            }
        }
    }

    /**
     * Persist the cursor (and shuffle bag) of an applied [pick], plus the id that
     * was actually written.
     *
     * [appliedId] is what makes a later id-list change resolvable: when the user
     * reorders or removes images, [reconcileCursor] continues after *that* image
     * instead of falling back to index 0. It is written synchronously and in the
     * same commit as the index, so the two can never disagree after a crash.
     *
     * [size] is the applied list's length when the caller knows it. The stored
     * cursor is clamped into it, so `size` ("the list ended") can never be
     * persisted — the rotation always keeps a valid next step.
     */
    fun commitIndex(
        context: Context,
        ruleId: String,
        pick: RotationPick,
        screen: String = SCREEN_BOTH,
        appliedId: String? = null,
        size: Int = 0
    ) {
        val prefs = rotation(context)
        migrateLegacyRotation(context, prefs, ruleId)
        commitIndexAt(prefs, ruleId, screen, pick, appliedId, size)
    }

    /**
     * [commitIndex] over an explicit rotation store; no Android beyond the prefs.
     *
     * [size] is the length of the list that was just applied. When it is known
     * the stored cursor is clamped into it, so the persisted state can never be
     * `size` — the old "ended" marker that stopped the rotation until the app was
     * opened again.
     */
    private fun commitIndexAt(
        prefs: SharedPreferences,
        ruleId: String,
        screen: String,
        pick: RotationPick,
        appliedId: String?,
        size: Int
    ) {
        val index = if (size > 0) normalizeCursor(pick.index, size) else pick.index
        val editor = prefs.edit().putInt(cursorKey(ruleId, screen), index)
        val bag = pick.bag
        if (bag != null) editor.putString(bagKey(ruleId, screen), bag)
        if (!appliedId.isNullOrEmpty()) {
            editor.putString(lastAppliedKey(ruleId, screen), appliedId)
        }
        editor.commit()
    }

    /**
     * The cursor to keep after a sync replaced the id list with [ids].
     *
     *  - an image that was applied last and still exists names the position:
     *    the rotation continues with **its new index + 1**, so reordering or
     *    removing *other* images never sends the user back to the first one,
     *  - when that image is gone (removed, or never recorded by an old build)
     *    the stored cursor is clamped into the new list — and only when the list
     *    really shrank; it is never reset to 0 and never left at `size`, the old
     *    "ended" marker that stopped the rotation,
     *  - an empty list carries no information at all (JS drops such a rule), so
     *    the cursor is returned untouched rather than cleared.
     *
     * Pure on purpose: no `Context`, no JSON — the force-stop rotation rule is
     * exactly this function, which keeps it verifiable in isolation.
     */
    fun reconcileCursor(cursor: Int, lastAppliedId: String, ids: List<String>): Int {
        if (ids.isEmpty()) return cursor
        if (lastAppliedId.isNotEmpty()) {
            val appliedAt = ids.indexOf(lastAppliedId)
            if (appliedAt >= 0) return appliedAt
        }
        return normalizeCursor(cursor, ids.size)
    }

    /**
     * Re-align the persisted rotation of [ruleId] with the id list [incoming]
     * just carried, and drop a shuffle bag that described the old list.
     *
     * This is the *only* thing a `syncRules` push may do to the cursor. It never
     * resets it: the rotation state lives in [ROTATION_PREFS_NAME] and is written
     * by the native runner alone.
     */
    private fun syncRotation(
        context: Context,
        ruleId: String,
        previous: JSONObject?,
        incoming: JSONObject
    ) {
        try {
            val prefs = rotation(context)
            migrateLegacyRotation(context, prefs, ruleId)
            val screen = screenScope(incoming)
            val ids = readIds(incoming)
            val key = cursorKey(ruleId, screen)
            val stored = prefs.getInt(key, NO_CURSOR)
            val applied = prefs.getString(lastAppliedKey(ruleId, screen), "").orEmpty()
            val next = reconcileCursor(stored, applied, ids)
            val previousIds = previous?.let { readIds(it) }
            val editor = prefs.edit()
            var changed = false
            if (next != stored) {
                editor.putInt(key, next)
                changed = true
            }
            if (previousIds != null && previousIds != ids) {
                // The bag holds indices of the old list; keeping it would deal
                // the wrong images (or the same one twice) after a reorder.
                editor.remove(bagKey(ruleId, screen))
                changed = true
            }
            if (changed) editor.apply()
            if (next != stored) {
                Log.i(
                    TAG,
                    "rule $ruleId rotation cursor $stored -> $next " +
                        "(screen=$screen ids=${ids.size} lastApplied=${applied.ifEmpty { "none" }})"
                )
            }
        } catch (error: Throwable) {
            // Rotation bookkeeping must never fail a schedule push.
            Log.e(TAG, "rule $ruleId: could not re-align the rotation cursor", error)
        }
    }

    /**
     * Adopt a cursor written by a build that predates the per-screen rotation
     * file (`rule:<id>:cursor` next to the rule payload). Without this, updating
     * the app would restart every rotation at the first image.
     */
    private fun migrateLegacyRotation(
        context: Context,
        prefs: SharedPreferences,
        ruleId: String
    ) {
        val legacyCursor = store(context).getInt(legacyCursorKey(ruleId), NO_CURSOR)
        val legacyBag = store(context).getString(legacyBagKey(ruleId), null)
        if (legacyCursor == NO_CURSOR && legacyBag == null) return

        val editor = prefs.edit()
        var copied = false
        SCREEN_SCOPES.forEach { screen ->
            val key = cursorKey(ruleId, screen)
            if (legacyCursor != NO_CURSOR && !prefs.contains(key)) {
                editor.putInt(key, legacyCursor)
                copied = true
            }
            val bag = bagKey(ruleId, screen)
            if (legacyBag != null && !prefs.contains(bag)) {
                editor.putString(bag, legacyBag)
                copied = true
            }
        }
        if (copied) editor.apply()
    }

    /**
     * The rotation scope of a rule: the screen its single ordered list drives.
     *
     * `target` is what `src/native/rules.ts` persists (`lock` / `home` / `both`),
     * so a rule retargeted to the other surface starts that surface's own
     * rotation instead of inheriting the previous one's index.
     */
    fun screenScope(config: JSONObject): String = when (config.optString("target", "")) {
        SCREEN_LOCK -> SCREEN_LOCK
        SCREEN_HOME -> SCREEN_HOME
        else -> SCREEN_BOTH
    }

    /** The image id the runner applied last for [ruleId] on [screen], or "". */
    fun readLastAppliedId(
        context: Context,
        ruleId: String,
        screen: String = SCREEN_BOTH
    ): String = rotation(context).getString(lastAppliedKey(ruleId, screen), "").orEmpty()

    /**
     * Arm [ruleId] for [triggerAt].
     *
     * Uses `setExactAndAllowWhileIdle` when the OS grants exact alarms. When it
     * does not (API 33+ without the user grant, or a revoked permission) the
     * occurrence is armed with `setAndAllowWhileIdle` and a second alarm
     * [BACKUP_DELAY_MS] later, still for the same trigger time.
     */
    private fun arm(context: Context, ruleId: String, triggerAt: Long) {
        val manager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
        if (manager == null) {
            Log.e(TAG, "AlarmManager unavailable for $ruleId")
            return
        }

        // Drop a primary / backstop left over from the previous occurrence
        // before the new one is armed, otherwise a stale backstop could fire
        // early and claim the new trigger.
        cancelAlarms(context, ruleId)

        val primary: PendingIntent? = pendingIntent(context, ruleId, ACTION_FIRE, triggerAt)
        if (primary == null) {
            Log.e(TAG, "could not create PendingIntent for $ruleId")
            return
        }

        val canExact = canScheduleExact(manager)

        if (canExact) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    manager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, primary)
                } else {
                    manager.setExact(AlarmManager.RTC_WAKEUP, triggerAt, primary)
                }
                Log.i(TAG, "rule $ruleId armed exactly for $triggerAt")
                return
            } catch (error: SecurityException) {
                // The user can revoke exact alarms between the check and the call.
                Log.e(TAG, "exact alarm denied for $ruleId; using the inexact backstop", error)
            }
        }

        armInexact(manager, context, ruleId, triggerAt)
    }

    /**
     * `setAndAllowWhileIdle` for [triggerAt], plus the [BACKUP_DELAY_MS] later
     * backstop. Both are `RTC_WAKEUP` so neither is lost to Doze.
     */
    private fun armInexact(
        manager: AlarmManager,
        context: Context,
        ruleId: String,
        triggerAt: Long
    ) {
        val primary: PendingIntent? = pendingIntent(context, ruleId, ACTION_FIRE, triggerAt)
        val backstop: PendingIntent? =
            pendingIntent(context, ruleId, ACTION_FIRE_BACKUP, triggerAt)
        if (primary == null || backstop == null) {
            Log.e(TAG, "could not create the inexact PendingIntents for $ruleId")
            return
        }

        try {
            manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, primary)
        } catch (error: Exception) {
            Log.e(TAG, "could not arm rule $ruleId", error)
            return
        }

        try {
            manager.setAndAllowWhileIdle(
                AlarmManager.RTC_WAKEUP,
                triggerAt + BACKUP_DELAY_MS,
                backstop
            )
            Log.i(
                TAG,
                "rule $ruleId armed inexactly for $triggerAt " +
                    "(+${BACKUP_DELAY_MS / 1_000}s backstop)"
            )
        } catch (error: Exception) {
            Log.e(TAG, "could not arm the backstop for $ruleId", error)
        }
    }

    /** Cancel every alarm [ruleId] may have armed (primary, backstop and retry). */
    private fun cancelAlarms(context: Context, ruleId: String) {
        for (action in ARMED_ACTIONS) {
            cancelAlarm(context, ruleId, action)
        }
    }

    /** Cancel the one alarm of [action] [ruleId] may have pending, if any. */
    private fun cancelAlarm(context: Context, ruleId: String, action: String) {
        val existing = PendingIntent.getBroadcast(
            context,
            requestCode(ruleId),
            fireIntent(context, ruleId, action, 0L),
            PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE
        ) ?: return
        try {
            val manager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
            manager?.cancel(existing)
            existing.cancel()
        } catch (error: Exception) {
            Log.e(TAG, "could not cancel $action for $ruleId", error)
        }
    }

    /** API 31+ gates exact alarms on a user grant; before that they are install-time. */
    private fun canScheduleExact(manager: AlarmManager): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            manager.canScheduleExactAlarms()
        } else {
            true
        }

    /**
     * One PendingIntent per (rule, action). The identity of a PendingIntent is
     * its request code plus the intent filter (action / data / type / class), so
     * a rule's primary and backstop never replace each other while the request
     * code stays unique per rule. Extras are ignored by that comparison — which
     * is exactly why the **data uri** exists: without it two rules whose ids
     * happen to hash to the same [requestCode] would share one PendingIntent,
     * and scheduling the second would silently cancel the first alarm (one rule
     * would then never fire while the app was closed). Extras are ignored by
     * that comparison, so updating them in place needs `FLAG_UPDATE_CURRENT`.
     */
    private fun pendingIntent(
        context: Context,
        ruleId: String,
        action: String,
        triggerAt: Long
    ): PendingIntent? = PendingIntent.getBroadcast(
        context,
        requestCode(ruleId),
        fireIntent(context, ruleId, action, triggerAt),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    /**
     * The explicit broadcast the alarm delivers.
     *
     * The component is set with `Intent(context, RuleAlarmReceiver::class.java)`
     * on purpose: a PendingIntent whose intent names no component cannot be
     * resolved to the receiver, and the alarm then simply never arrives (no
     * error, no log). The `wallflow://rule/<id>/<action>` data uri makes the
     * intent — and therefore the PendingIntent identity — unique per rule *and*
     * per alarm kind, so no rule can ever overwrite another rule's alarm.
     */
    private fun fireIntent(
        context: Context,
        ruleId: String,
        action: String,
        triggerAt: Long
    ): Intent = Intent(context, RuleAlarmReceiver::class.java)
        .setAction(action)
        .setData(Uri.parse("$DATA_SCHEME://rule/$ruleId/$action"))
        .putExtra(EXTRA_RULE_ID, ruleId)
        .putExtra(EXTRA_TRIGGER_AT, triggerAt)

    /**
     * Keep [WallflowService] in step with the persisted rule set: running while
     * at least one rule is active, stopped once the last rule is gone.
     */
    private fun syncService(context: Context) {
        try {
            WallflowService.sync(context)
        } catch (error: Throwable) {
            Log.e(TAG, "could not sync the keep-alive service", error)
        }
    }

    /**
     * The next fire time of one trigger kind:
     *
     *  - `daily` / `weekday` — the next local `HH:MM` (weekday: on a selected day),
     *  - `sunrise` — the next computed local sunrise / sunset (or the fixed
     *    06:30 / 18:30 fallback, which is logged),
     *  - `battery` / `wifi` — the next service-tick sample time; they have no
     *    alarm, but the value feeds the report and the tick,
     *  - everything else — `now + intervalMinutes`.
     */
    private fun nextFireAt(ruleId: String, config: JSONObject, now: Long): Long {
        val trigger = config.optString("trigger", "")
        val at = config.optString("at", "")

        if (trigger == "sunrise") {
            return nextSolarFireAt(ruleId, config, now)
        }

        if ((trigger == "daily" || trigger == "weekday") && at.isNotEmpty()) {
            val calendar = nextWallClock(at, now)
            if (trigger == "weekday") {
                val days = readDays(config)
                if (days.isNotEmpty()) {
                    var guard = 0
                    while (guard < 8 && !days.contains(calendar.get(Calendar.DAY_OF_WEEK) - 1)) {
                        calendar.add(Calendar.DAY_OF_YEAR, 1)
                        guard += 1
                    }
                }
            }
            return calendar.timeInMillis
        }

        if (trigger == "battery" || trigger == "wifi") {
            return now + POLL_INTERVAL_MS
        }

        val intervalMinutes = config.optLong("intervalMinutes", 0L)
        return if (intervalMinutes > 0L) now + intervalMinutes * MINUTE_MS else 0L
    }

    /**
     * The next fire time of a persisted rule, with a fallback to the interval
     * stored next to the payload.
     *
     * `schedule()` keeps the interval in its own preference as well as inside
     * the JSON; a payload written by an older build (or edited by hand) can
     * therefore have an interval but no `intervalMinutes`. Falling back here is
     * what keeps such a rule repeating instead of being cancelled by the tick.
     */
    private fun nextFireAt(context: Context, ruleId: String, config: JSONObject, now: Long): Long {
        val configured = nextFireAt(ruleId, config, now)
        if (configured > 0L) return configured
        val interval = readIntervalMs(context, ruleId)
        return if (interval > 0L) now + interval else 0L
    }

    // ------------------------------------------------------- trigger evaluation

    /**
     * What one polled-trigger sample decided. The service tick only applies on
     * [Fire]; [Wait] and [Cannot] just keep the schedule alive and are logged
     * once when their detail changes (so a Wi-Fi rule that cannot read the SSID
     * does not flood the ring buffer every 15 s).
     */
    private sealed class PollVerdict {
        class Fire(val detail: String) : PollVerdict()
        class Wait(val detail: String) : PollVerdict()
        class Cannot(val reason: String) : PollVerdict()
    }

    /** Route a sample to the evaluator of its trigger kind. */
    private fun evaluatePolled(context: Context, ruleId: String, config: JSONObject): PollVerdict =
        when (config.optString("trigger", "")) {
            "battery" -> evaluateBattery(context, ruleId, config)
            "wifi" -> evaluateWifi(context, ruleId, config)
            else -> PollVerdict.Cannot("not a device-polled trigger")
        }

    /**
     * `battery`: fire once when the level first drops **below** the configured
     * threshold, then stay latched until it climbs back above `threshold + 5%`.
     *
     * The latch is persisted ([batteryLatchedKey]), because the service can be
     * restarted (or the process killed) while the level is low; without it the
     * first tick after every restart would fire again.
     */
    private fun evaluateBattery(context: Context, ruleId: String, config: JSONObject): PollVerdict {
        val threshold = triggerConfig(config).optInt("threshold", 20).coerceIn(0, 100)
        val level = batteryPercent(context)
            ?: return PollVerdict.Cannot("BatteryManager did not return a battery level")

        val prefs = store(context)
        val latched = prefs.getBoolean(batteryLatchedKey(ruleId), false)
        return when {
            level < threshold && !latched -> {
                // Latch before the apply: a slow wallpaper write must not let the
                // next tick decide "below threshold" a second time.
                prefs.edit().putBoolean(batteryLatchedKey(ruleId), true).commit()
                PollVerdict.Fire("level=$level% threshold=$threshold% latched=true")
            }
            level < threshold ->
                PollVerdict.Wait("level=$level% threshold=$threshold% latched (reset above ${threshold + BATTERY_RESET_MARGIN}%)")
            latched && level > threshold + BATTERY_RESET_MARGIN -> {
                prefs.edit().putBoolean(batteryLatchedKey(ruleId), false).commit()
                PollVerdict.Wait("level=$level% recovered above ${threshold + BATTERY_RESET_MARGIN}%; latch reset")
            }
            else -> PollVerdict.Wait("level=$level% threshold=$threshold% latched=$latched")
        }
    }

    /**
     * `wifi`: fire once per connection to the configured SSID.
     *
     * The latch is the SSID the last fire happened for ([wifiLastSsidKey]); a
     * disconnect clears it (the stored SSID becomes empty) so reconnecting fires
     * again. Reading the SSID needs `ACCESS_FINE_LOCATION` on API 27+ and the
     * location service; when that is missing [readWifiSsid] returns the exact
     * reason and no fire is attempted.
     */
    private fun evaluateWifi(context: Context, ruleId: String, config: JSONObject): PollVerdict {
        val target = triggerConfig(config).optString("ssid", "").trim()
        val lookup = readWifiSsid(context)
        lookup.reason?.let { reason -> return PollVerdict.Cannot(reason) }

        val ssid = lookup.ssid.orEmpty()
        val prefs = store(context)
        val last = prefs.getString(wifiLastSsidKey(ruleId), "").orEmpty()

        if (ssid.isEmpty()) {
            // Not connected: forget the latch so the next connection (even to
            // the same network) is a new connection and fires again.
            if (last.isNotEmpty()) {
                prefs.edit().putString(wifiLastSsidKey(ruleId), "").commit()
            }
            return PollVerdict.Wait(
                "not connected; waiting for ${target.ifEmpty { "any Wi-Fi" }}"
            )
        }

        val matches = target.isEmpty() || ssid == target
        if (!matches) {
            // Connected to a different network: the watched connection ended, so
            // the next (re)connection to the target is a fresh one and must fire.
            if (last.isNotEmpty()) {
                prefs.edit().putString(wifiLastSsidKey(ruleId), "").commit()
            }
            return PollVerdict.Wait("connected to $ssid; waiting for $target")
        }
        if (last == ssid) {
            return PollVerdict.Wait("ssid=$ssid already fired for this connection")
        }

        // Latch before the apply, for the same reason as the battery latch.
        prefs.edit().putString(wifiLastSsidKey(ruleId), ssid).commit()
        return PollVerdict.Fire("ssid=$ssid target=${target.ifEmpty { "any" }}")
    }

    /**
     * Record one polled-trigger decision, but only when it differs from the
     * previous one. A sample runs every service tick (15 s); logging "level 55%
     * is above 20%" each time would flush the ring buffer the self-check screen
     * reads, so the detail is the dedupe key. A fire is always logged by the
     * caller and only refreshes the key here ([record] = false).
     */
    private fun notePollChange(
        context: Context,
        ruleId: String,
        trigger: String,
        result: String,
        detail: String,
        record: Boolean = true
    ) {
        val key = "$result|${detail.take(DETAIL_LIMIT)}"
        val prefs = store(context)
        if (prefs.getString(selfCheckKey(ruleId), null) == key) return
        prefs.edit().putString(selfCheckKey(ruleId), key).apply()
        if (!record) return
        RuleRunner.record(
            "rule=$ruleId trigger=$trigger source=service step=tick-poll " +
                "result=$result detail=${detail.take(DETAIL_LIMIT)}"
        )
    }

    /** A `WifiManager` SSID read: either a name ("" = disconnected) or a reason. */
    private data class SsidLookup(val ssid: String?, val reason: String?)

    /**
     * The current SSID, or the reason it cannot be read.
     *
     * `WifiManager.connectionInfo` is the API that exposes the SSID to a
     * background service; on API 27+ it is redacted unless the app holds
     * `ACCESS_FINE_LOCATION` **and** location is switched on, so both cases are
     * reported with their own message instead of failing silently.
     */
    @Suppress("DEPRECATION")
    private fun readWifiSsid(context: Context): SsidLookup {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val granted = context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) ==
                PackageManager.PERMISSION_GRANTED
            if (!granted) {
                return SsidLookup(
                    null,
                    "cannot read the SSID: ACCESS_FINE_LOCATION is not granted " +
                        "(required on API 27+; grant 定位 in the app permissions)"
                )
            }
        }

        val manager = context.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            ?: return SsidLookup(null, "WifiManager is not available on this device")

        val info = try {
            manager.connectionInfo
        } catch (error: Throwable) {
            return SsidLookup(null, "could not read connectionInfo: ${describe(error)}")
        }
        if (info == null) {
            return SsidLookup(null, "WifiManager returned no connection info")
        }

        if (info.networkId == -1) return SsidLookup("", null)

        var ssid = info.ssid.orEmpty()
        if (ssid.length >= 2 && ssid.startsWith("\"") && ssid.endsWith("\"")) {
            ssid = ssid.substring(1, ssid.length - 1)
        }
        if (ssid.isEmpty() || ssid == "<unknown ssid>") {
            return SsidLookup(
                null,
                "the SSID is hidden (\"<unknown ssid>\"): turn location on and grant " +
                    "ACCESS_FINE_LOCATION"
            )
        }
        return SsidLookup(ssid, null)
    }

    /** The current battery percentage, or null when the platform cannot answer. */
    @Suppress("DEPRECATION")
    private fun batteryPercent(context: Context): Int? {
        val manager = context.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
        if (manager != null) {
            try {
                val level = manager.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
                if (level in 0..100) return level
            } catch (error: Throwable) {
                Log.w(TAG, "BatteryManager capacity unavailable; reading the sticky intent", error)
            }
        }

        return try {
            val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
            val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
            if (level >= 0 && scale > 0) (level * 100f / scale).roundToInt().coerceIn(0, 100) else null
        } catch (error: Throwable) {
            Log.e(TAG, "could not read the battery level", error)
            null
        }
    }

    /**
     * The next local sunrise / sunset of a `sunrise` rule, from the coordinates
     * carried in the payload (originally the app settings).
     *
     * No coordinates (or a polar day / night, where no event exists) falls back
     * to 06:30 / 18:30, and the fallback is logged once per rule and day so the
     * self-check log states the truth instead of pretending the time is real.
     */
    private fun nextSolarFireAt(ruleId: String, config: JSONObject, now: Long): Long {
        val event = if (triggerConfig(config).optString("when", "sunrise") == "sunset") {
            "sunset"
        } else {
            "sunrise"
        }
        val fallbackClock = if (event == "sunset") SOLAR_FALLBACK_SUNSET else SOLAR_FALLBACK_SUNRISE

        val latitude = config.optDouble("latitude", Double.NaN)
            .takeIf { it.isFinite() }
            ?: triggerConfig(config).optDouble("latitude", Double.NaN)
        val longitude = config.optDouble("longitude", Double.NaN)
            .takeIf { it.isFinite() }
            ?: triggerConfig(config).optDouble("longitude", Double.NaN)
        val hasCoordinates = latitude.isFinite() &&
            longitude.isFinite() &&
            latitude >= -90.0 && latitude <= 90.0 &&
            longitude >= -180.0 && longitude <= 180.0

        if (!hasCoordinates) {
            noteSolarFallback(
                ruleId,
                "$event fallback $fallbackClock (no latitude/longitude in settings)"
            )
            return nextWallClock(fallbackClock, now).timeInMillis
        }

        for (offset in 0 until SOLAR_LOOKAHEAD_DAYS) {
            val day = Calendar.getInstance().apply {
                timeInMillis = now
                add(Calendar.DAY_OF_YEAR, offset)
                set(Calendar.HOUR_OF_DAY, 0)
                set(Calendar.MINUTE, 0)
                set(Calendar.SECOND, 0)
                set(Calendar.MILLISECOND, 0)
            }
            val minutes = solarMinutes(day, event, latitude, longitude) ?: continue
            val at = (day.clone() as Calendar).apply { add(Calendar.MINUTE, minutes) }
            if (at.timeInMillis > now) return at.timeInMillis
        }

        noteSolarFallback(
            ruleId,
            "$event fallback $fallbackClock " +
                "(no $event at $latitude,$longitude the next $SOLAR_LOOKAHEAD_DAYS days)"
        )
        return nextWallClock(fallbackClock, now).timeInMillis
    }

    /**
     * Local minutes-of-day of [event] on [day], or null when the sun does not
     * cross the horizon that day (polar day / night).
     *
     * NOAA's solar-position approximation — equation of time + declination →
     * hour angle → UTC event time — then the device's UTC offset for that date
     * turns it into local wall-clock minutes. [longitude] is east positive.
     */
    private fun solarMinutes(
        day: Calendar,
        event: String,
        latitude: Double,
        longitude: Double
    ): Int? {
        val gamma = 2.0 * Math.PI / 365.0 * (day.get(Calendar.DAY_OF_YEAR) - 1)
        val eqTime = 229.18 * (
            0.000075 +
                0.001868 * cos(gamma) -
                0.032077 * sin(gamma) -
                0.014615 * cos(2 * gamma) -
                0.040849 * sin(2 * gamma)
            )
        val decl = 0.006918 -
            0.399912 * cos(gamma) +
            0.070257 * sin(gamma) -
            0.006758 * cos(2 * gamma) +
            0.000907 * sin(2 * gamma) -
            0.002697 * cos(3 * gamma) +
            0.00148 * sin(3 * gamma)

        val latRad = Math.toRadians(latitude)
        val cosHa = cos(Math.toRadians(90.833)) / (cos(latRad) * cos(decl)) -
            tan(latRad) * tan(decl)
        if (!cosHa.isFinite() || cosHa < -1.0 || cosHa > 1.0) return null

        val ha = Math.toDegrees(acos(cosHa))
        val utc = if (event == "sunset") {
            720.0 - 4.0 * (longitude - ha) - eqTime
        } else {
            720.0 - 4.0 * (longitude + ha) - eqTime
        }
        val offsetMinutes = TimeZone.getDefault().getOffset(day.timeInMillis) / MINUTE_MS.toInt()
        var local = (utc + offsetMinutes) % 1440.0
        if (local < 0) local += 1440.0
        return local.roundToInt() % 1440
    }

    /** Log a solar fallback once per rule and day (the tick recomputes it often). */
    private fun noteSolarFallback(ruleId: String, message: String) {
        val day = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())
        val key = "$ruleId|$day"
        val added = solarFallbackNoted.add(key)
        if (!added) return
        RuleRunner.record(
            "rule=$ruleId trigger=sunrise step=solar-fallback detail=${message.take(DETAIL_LIMIT)}"
        )
    }

    /** The rule's own trigger config (`threshold` / `ssid` / `when`). */
    private fun triggerConfig(config: JSONObject): JSONObject =
        config.optJSONObject("config") ?: JSONObject()

    /** The `clock:<date>@<HH:mm>` slot the report shows for a daily rule. */
    private fun clockSlotFor(config: JSONObject, reference: Long): String {
        val day = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date(reference))
        val at = config.optString("at", "").ifEmpty { "08:00" }
        return "clock:$day@$at"
    }

    /** The self-check detail of a `battery` rule (read-only, never latches). */
    private fun batterySelfCheck(context: Context, ruleId: String, config: JSONObject): String {
        val threshold = triggerConfig(config).optInt("threshold", 20).coerceIn(0, 100)
        val level = batteryPercent(context)
        val latched = store(context).getBoolean(batteryLatchedKey(ruleId), false)
        return if (level == null) {
            "BatteryManager did not return a level; cannot evaluate threshold=$threshold%"
        } else {
            "level=$level% threshold=$threshold% latched=$latched " +
                "(reset above ${threshold + BATTERY_RESET_MARGIN}%)"
        }
    }

    /** The self-check detail of a `wifi` rule (read-only). */
    private fun wifiSelfCheck(context: Context, ruleId: String, config: JSONObject): String {
        val target = triggerConfig(config).optString("ssid", "").trim()
        val lookup = readWifiSsid(context)
        lookup.reason?.let { reason -> return reason }
        val ssid = lookup.ssid.orEmpty()
        val last = store(context).getString(wifiLastSsidKey(ruleId), "").orEmpty()
        return if (ssid.isEmpty()) {
            "not connected; target=${target.ifEmpty { "any Wi-Fi" }}"
        } else {
            "ssid=$ssid target=${target.ifEmpty { "any" }} last=$last"
        }
    }

    /** The self-check detail of a `sunrise` rule (read-only, no fallback log). */
    private fun solarSelfCheck(config: JSONObject, now: Long): String {
        val event = if (triggerConfig(config).optString("when", "sunrise") == "sunset") {
            "sunset"
        } else {
            "sunrise"
        }
        val latitude = config.optDouble("latitude", Double.NaN)
            .takeIf { it.isFinite() }
            ?: triggerConfig(config).optDouble("latitude", Double.NaN)
        val longitude = config.optDouble("longitude", Double.NaN)
            .takeIf { it.isFinite() }
            ?: triggerConfig(config).optDouble("longitude", Double.NaN)
        val hasCoordinates = latitude.isFinite() &&
            longitude.isFinite() &&
            latitude >= -90.0 && latitude <= 90.0 &&
            longitude >= -180.0 && longitude <= 180.0
        if (!hasCoordinates) {
            val fallback = if (event == "sunset") SOLAR_FALLBACK_SUNSET else SOLAR_FALLBACK_SUNRISE
            return "$event fallback $fallback (no latitude/longitude in settings)"
        }
        val day = Calendar.getInstance().apply {
            timeInMillis = now
            set(Calendar.HOUR_OF_DAY, 0)
            set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }
        val minutes = solarMinutes(day, event, latitude, longitude)
            ?: return "$event has no event at $latitude,$longitude (polar day/night); " +
                "using the fixed fallback"
        return "$event at ${String.format(Locale.US, "%02d:%02d", minutes / 60, minutes % 60)} " +
            "from $latitude,$longitude"
    }

    /**
     * Persist [next] synchronously. The 15 s tick relies on this: a next fire
     * that was only queued with `apply()` could be read back as still due by the
     * next tick and fire the same occurrence twice.
     */
    private fun storeNext(context: Context, ruleId: String, next: Long) {
        store(context).edit().putLong(nextKey(ruleId), next).commit()
    }

    /** The most useful one-line description of a failure. */
    private fun describe(error: Throwable): String {
        val detail = error.message?.trim().orEmpty()
        return if (detail.isEmpty()) error.javaClass.simpleName else detail
    }

    /** The next local `HH:MM` strictly after [now] (today if still ahead, else tomorrow). */
    private fun nextWallClock(at: String, now: Long): Calendar {
        val parts = at.split(":")
        val hour = parts.getOrNull(0)?.trim()?.toIntOrNull() ?: 8
        val minute = parts.getOrNull(1)?.trim()?.toIntOrNull() ?: 0

        val calendar = Calendar.getInstance()
        calendar.timeInMillis = now
        calendar.set(Calendar.HOUR_OF_DAY, hour.coerceIn(0, 23))
        calendar.set(Calendar.MINUTE, minute.coerceIn(0, 59))
        calendar.set(Calendar.SECOND, 0)
        calendar.set(Calendar.MILLISECOND, 0)
        if (calendar.timeInMillis <= now) {
            calendar.add(Calendar.DAY_OF_YEAR, 1)
        }
        return calendar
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

    private fun randomIndex(size: Int, last: Int): Int {
        if (size <= 1) return 0
        val index = Random.nextInt(size)
        // rotate away from the previous image so a shuffle never repeats
        return if (index == last) (index + 1 + Random.nextInt(size - 1)) % size else index
    }

    private fun readBag(prefs: SharedPreferences, key: String): List<Int> {
        val raw = prefs.getString(key, null) ?: return emptyList()
        if (raw.isEmpty()) return emptyList()
        return raw.split(",").mapNotNull { entry -> entry.trim().toIntOrNull() }
    }

    /** The ordered wallpaper ids of a rule payload, empty when it carries none. */
    private fun readIds(config: JSONObject): List<String> {
        val array = config.optJSONArray("ids") ?: return emptyList()
        val ids = ArrayList<String>(array.length())
        for (index in 0 until array.length()) {
            val id = array.optString(index, "")
            if (id.isNotEmpty()) ids.add(id)
        }
        return ids
    }

    /**
     * Two configs describe the same schedule when their trigger shape matches;
     * wallpaper lists / framings may change without disturbing the next alarm.
     *
     * `when` (sunrise / sunset) is part of the shape: switching it moves the
     * fire time, so it must re-plan. The battery threshold / Wi-Fi SSID are not
     * schedule fields, but they are compared too so a changed threshold can
     * release the persisted latch (see [schedule]).
     */
    private fun sameTiming(left: JSONObject, right: JSONObject): Boolean {
        val leftConfig = triggerConfig(left)
        val rightConfig = triggerConfig(right)
        return left.optString("trigger") == right.optString("trigger") &&
            left.optString("at") == right.optString("at") &&
            left.optLong("intervalMinutes", -1L) == right.optLong("intervalMinutes", -1L) &&
            left.optJSONArray("days")?.toString() == right.optJSONArray("days")?.toString() &&
            leftConfig.optString("when") == rightConfig.optString("when") &&
            leftConfig.optInt("threshold", -1) == rightConfig.optInt("threshold", -1) &&
            leftConfig.optString("ssid") == rightConfig.optString("ssid")
    }

    private fun store(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    /**
     * The rotation store: the cursor / shuffle bag / last applied image of every
     * rule, keyed by rule id **and** screen.
     *
     * A file of its own on purpose. `syncRules` rewrites [PREFS_NAME] on every
     * app start (it cancels the rules of the still-empty JS state and re-adds
     * them a moment later), and the rotation must not be collateral damage of
     * that: only the native runner ([peekIndex] / [commitIndex]) writes here, and
     * [reconcileCursor] is the only thing a sync may change.
     */
    private fun rotation(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(ROTATION_PREFS_NAME, Context.MODE_PRIVATE)

    private fun readRuleIds(prefs: SharedPreferences): Set<String> =
        prefs.getStringSet(KEY_RULE_IDS, mutableSetOf())?.toSet() ?: emptySet()

    private fun configKey(ruleId: String) = "rule:$ruleId:config"
    private fun nextKey(ruleId: String) = "rule:$ruleId:next"
    private fun intervalKey(ruleId: String) = "rule:$ruleId:interval"

    /** One rotation field of one rule on one screen (see [rotation]). */
    private fun rotationKey(ruleId: String, screen: String, name: String) =
        "rule:$ruleId:screen:$screen:$name"

    /** Index of the image that was applied last on [screen] ([NO_CURSOR] = never). */
    private fun cursorKey(ruleId: String, screen: String) = rotationKey(ruleId, screen, "cursor")

    /** Id of the image that was applied last on [screen], "" until the first apply. */
    private fun lastAppliedKey(ruleId: String, screen: String) =
        rotationKey(ruleId, screen, "lastAppliedId")

    /** Remaining `shuffle` indices for [screen]. */
    private fun bagKey(ruleId: String, screen: String) = rotationKey(ruleId, screen, "bag")

    /**
     * The pre-[ROTATION_PREFS_NAME] cursor / bag of an older build, still written
     * next to the rule payload. Read once by [migrateLegacyRotation] and never
     * written again.
     */
    private fun legacyCursorKey(ruleId: String) = "rule:$ruleId:cursor"
    private fun legacyBagKey(ruleId: String) = "rule:$ruleId:bag"

    /** The occurrence already applied, so a duplicate alarm for it is ignored. */
    private fun handledKey(ruleId: String) = "rule:$ruleId:handled"

    /** When the rule last applied a wallpaper successfully (the interval gate). */
    private fun firedKey(ruleId: String) = "rule:$ruleId:lastFireAt"

    /**
     * The last slot the rule applied (see [readSlot] / [markSlotFired]): the
     * idempotency key that makes a service tick and an alarm for the same
     * occurrence apply exactly one wallpaper.
     */
    private fun firedSlotKey(ruleId: String) = "rule:$ruleId:slot"

    /** Why the last attempt failed, and when — readable from the status screen. */
    private fun errorKey(ruleId: String) = "rule:$ruleId:lastError"

    /**
     * Until when the next delivery of the rule may skip its interval gate: set by
     * a test alarm ([armTestAlarm]) and consumed by [RuleRunner] once.
     */
    private fun gateBypassKey(ruleId: String) = "rule:$ruleId:gateBypassUntil"
    private fun errorAtKey(ruleId: String) = "rule:$ruleId:lastErrorAt"

    /**
     * The `battery` latch: true between "fired below the threshold" and "the
     * level climbed back above threshold + 5%".
     */
    private fun batteryLatchedKey(ruleId: String) = "rule:$ruleId:batteryLatched"

    /**
     * The `wifi` latch: the SSID the rule last fired for. Cleared on disconnect
     * so reconnecting to the same network fires again (once per connection).
     */
    private fun wifiLastSsidKey(ruleId: String) = "rule:$ruleId:wifiLastSsid"

    /** Last polled-trigger detail logged, so an unchanged sample is not re-logged. */
    private fun selfCheckKey(ruleId: String) = "rule:$ruleId:selfCheck"

    /** Every action an alarm for one rule can carry. */
    private val ARMED_ACTIONS = arrayOf(ACTION_FIRE, ACTION_FIRE_BACKUP, ACTION_FIRE_RETRY)

    /**
     * Triggers applied by a broadcast: [ScreenOnReceiver] hands their
     * `ACTION_SCREEN_OFF` / `ACTION_USER_PRESENT` delivery to [RuleRunner].
     * They carry no `intervalMinutes` / `at`, are persisted with a `next` of 0
     * and are never armed by AlarmManager.
     */
    private val BROADCAST_TRIGGERS = setOf("screen", "unlock")

    /**
     * Triggers the service tick samples from live device state (`battery` /
     * `wifi`). They have no alarm and no `at`; [runServiceTick] evaluates them
     * every [POLL_INTERVAL_MS] and their latch makes them fire once per event.
     */
    private val POLLED_TRIGGERS = setOf("battery", "wifi")

    /**
     * Every trigger that is not clock driven. Their payload cannot be placed by
     * [nextFireAt] with an interval, so [schedule] persists them without an
     * alarm: `screen` / `unlock` wait for their receiver, `battery` / `wifi` for
     * the service tick.
     */
    private val EVENT_TRIGGERS = BROADCAST_TRIGGERS + POLLED_TRIGGERS

    /** True when the trigger is delivered by a broadcast receiver. */
    private fun isBroadcastDriven(config: JSONObject): Boolean =
        config.optString("trigger") in BROADCAST_TRIGGERS

    /** True when the trigger is sampled by the service tick. */
    private fun isPolled(config: JSONObject): Boolean =
        config.optString("trigger") in POLLED_TRIGGERS

    /** True when [config] is not clock driven (no alarm; broadcast or polled). */
    private fun isEventDriven(config: JSONObject): Boolean =
        config.optString("trigger") in EVENT_TRIGGERS
}
