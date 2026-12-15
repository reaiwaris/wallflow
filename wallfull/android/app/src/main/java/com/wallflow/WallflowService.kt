package com.wallflow

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.bluetooth.BluetoothDevice
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The schedule owner: a foreground service that ticks every 15 seconds.
 *
 * Why this exists
 * ---------------
 * A one-shot AlarmManager chain is not reliable enough on some OEM builds
 * (ColorOS in particular throttles / defers alarms aggressively), so a rule
 * could sit overdue for hours while the app was closed. This service owns the
 * schedule instead: while at least one rule is persisted it stays in the
 * foreground, and [tick] runs every [TICK_INTERVAL_MS] on the main looper. One
 * tick calls [RuleScheduler.runServiceTick], which reads the persisted rules and
 * applies every rule whose stored next fire time is due through
 * [RuleRunner.applyRule]. It is also where the device-state triggers are
 * **evaluated**: a `battery` rule reads `BatteryManager` and fires on the first
 * crossing below its threshold (latched until the level recovers), and a `wifi`
 * rule reads the current SSID and fires once per connection. A `screen` /
 * `unlock` rule has no clock occurrence at all — its broadcast receiver applies
 * it. The wallpaper therefore rotates while the app is backgrounded **or swiped
 * away from recents**, without waiting for an alarm.
 *
 * AlarmManager stays as the backup
 * --------------------------------
 * [RuleScheduler] still arms the next fire time for every alarm-driven rule
 * (`interval` / `daily` / `weekday` / `sunrise`). If the process is killed, that
 * alarm delivers to [RuleAlarmReceiver], which starts this service again;
 * [onStartCommand] runs one immediate catch-up tick, so the due rule is applied
 * at once and its next slot is computed from *now* — a backlog of missed slots
 * is never replayed. Both paths go through the idempotent [RuleRunner] slot
 * gate, so an alarm and a tick for the same occurrence apply exactly one
 * wallpaper.
 *
 * Not stopping on a swipe-away
 * ----------------------------
 * [onTaskRemoved] deliberately does not stop the service (the manifest sets
 * `stopWithTask="false"`). It arms a [TASK_RESTART_DELAY_MS] AlarmManager restart
 * as a belt-and-braces for an OEM that kills the process immediately, and asks
 * for a start itself after the same delay. [START_STICKY] covers a plain process
 * kill: the system brings the service back, and [onStartCommand] resumes the
 * tick loop.
 *
 * It also owns the screen-state broadcast registration: `ACTION_SCREEN_OFF` is
 * declared in the manifest *and* registered dynamically here, because modern
 * Android does not reliably deliver that broadcast to a manifest receiver.
 * `ACTION_SCREEN_ON` is registered dynamically too — it is only a fast recovery
 * path for an ACTION_SCREEN_OFF apply that never landed, so it only matters while
 * the keeper is alive. `ACTION_USER_PRESENT` stays in the manifest, so an unlock
 * still applies its wallpaper when the app is killed and this service is not
 * running. A `screen` rule therefore applies while the display is off — the
 * screen-on path never rotates on its own, so merely opening the app never
 * rotates the wallpaper. The dynamic registration is a runtime object, so
 * [onStartCommand] re-asserts it on every start (a sticky or task-removal restart
 * rebuilds the process and with it the registration), and its outcome is written
 * to the [RuleRunner] ring buffer, so the self-check screen can tell "no
 * registration" from "no broadcast".
 *
 * Connectivity and Bluetooth are push, not poll
 * ---------------------------------------------
 * A `wifi` rule used to wait for the [TICK_INTERVAL_MS] scan, which is up to
 * 15 s after the phone joined a network; a `bluetooth` rule has no clock
 * occurrence at all. The keeper therefore also owns the device-event
 * registrations while it runs:
 *
 *  - `ConnectivityManager.registerDefaultNetworkCallback` (onAvailable / onLost),
 *  - a dynamic receiver for `WifiManager.NETWORK_STATE_CHANGED_ACTION` and
 *    `ConnectivityManager.CONNECTIVITY_ACTION`,
 *  - a dynamic receiver for `BluetoothDevice.ACTION_ACL_CONNECTED` /
 *    `ACTION_ACL_DISCONNECTED`.
 *
 * Each delivery is handed to [RuleRunner.evaluateWifiEvent] /
 * [RuleRunner.evaluateBluetoothEvent] on [connectivityWorker] — never on the
 * main thread, because the evaluation can write a wallpaper. A connection is
 * normally applied within a few hundred millis instead of at the next tick. The
 * 15 s tick stays as the safety net, and both paths share the persisted latch
 * (and the per-slot gate inside [RuleRunner]), so one connection applies exactly
 * one wallpaper even when the callback and the broadcast both report it. Every
 * event logs one summary line: `event=wifi ssid=… applied=…` /
 * `event=bluetooth name=… applied=…`, plus a registration line for each
 * receiver below so "no line at all" can be told from "no registration".
 *
 * Screen work has its own thread
 * ------------------------------
 * [screenWorker] is a dedicated single-thread executor handed to [RuleRunner]
 * (`attachScreenExecutor`) and used for every screen broadcast. It is **not**
 * [worker]: a 15 s tick that happens to be decoding a photo must never queue in
 * front of a screen pulse, and a screen-off write that is still running must
 * never delay the next tick. A pulse **starts** on this thread at
 * ACTION_SCREEN_OFF — the receiver has already stamped `t0` and taken the event
 * wake lock, so the ~1 s `setBitmap` begins at screen-off and is never cut short
 * by the display coming back. The same thread applies a pulse **first** and
 * pre-decodes the next image afterwards (one bitmap, at most two in the cache),
 * so the wallpaper write never waits for a prefetch. [onDestroy] detaches and
 * shuts it down with `shutdown()` — deliberate, because it lets an in-flight
 * `setBitmap` finish instead of cancelling the switch; the fallback inside
 * [RuleRunner] covers a broadcast that started the process without the keeper.
 *
 * Screen-off catch-up
 * -------------------
 * `screen` rules have no clock occurrence, so the tick above never applies them.
 * If the process was killed around ACTION_SCREEN_OFF and an alarm or this
 * service's own restart brings the keeper back **while the display is still
 * off**, [onStartCommand] asks [RuleRunner.catchUpScreenOff] to finish the missed
 * switch at once. The catch-up owns its own deduplication (one switch per
 * display-off session) and refuses to run on an interactive display, which is
 * what keeps an ordinary Activity resume from rotating the wallpaper: a resume
 * only ever happens with the screen on, so this is an alarm / restart path only.
 *
 * Foreground contract
 * -------------------
 * [startForeground] must follow [Context.startForegroundService] within 5 s or
 * the OS throws and kills the process. [enterForeground] is therefore called
 * from [onCreate] *and* from [onStartCommand], after the notification channel was
 * ensured, and it declares the `specialUse` type explicitly on API 34+ so a
 * targetSdk 34+ build cannot fail with `MissingForegroundServiceTypeException`.
 * A refused start (API 31+ `ForegroundServiceStartNotAllowedException` when the
 * app is in the background) is caught by the companion [start]; the next
 * foreground visit, alarm or boot retries.
 *
 * Every tick decision is written to the [RuleRunner] ring buffer, which
 * `WallpaperModule.getRuleLog` exposes to the self-check screen.
 */
class WallflowService : Service() {

    /** The dynamic `ACTION_SCREEN_OFF` registration; null while not registered. */
    private var screenOffReceiver: BroadcastReceiver? = null

    /** True once a foreground notification was posted; avoids double posting. */
    private var foreground = false

    /**
     * The channel the current notification was built for. Normally [CHANNEL_ID],
     * but [ensureChannel] falls back to [FALLBACK_CHANNEL_ID] when an OEM refuses
     * to create the primary channel; the foreground notification must then use
     * the channel that actually exists.
     */
    private var notificationChannelId = CHANNEL_ID

    /**
     * One worker for the tick body: it reads and writes SharedPreferences and
     * arms alarms, which must never block the main looper. A single thread also
     * means two ticks can never overlap; [tickInFlight] additionally drops a tick
     * that arrives while the previous one is still running.
     */
    private val worker = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "wallflow-service").apply { isDaemon = true }
    }

    /**
     * The dedicated screen-broadcast thread, owned by this service and installed
     * into [RuleRunner] for the lifetime of the keeper.
     *
     * It exists so a display pulse never waits for a tick (and the tick never
     * waits for a pulse): the previous single rule worker could have a ~2 s
     * decode in front of an ACTION_SCREEN_OFF, which is exactly the latency the
     * screen-off path must not have. One thread keeps the screen events
     * themselves serialized.
     */
    private val screenWorker = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "wallflow-screen").apply { isDaemon = true }
    }

    /**
     * The dedicated connectivity / Bluetooth event thread.
     *
     * Every network and ACL delivery is evaluated here, never on the main looper
     * and never on [worker]: an event path that has to write a wallpaper can take
     * a second, and it must neither block the broadcast callback nor queue behind
     * (or delay) a 15 s tick. One thread also serializes the events, so the
     * candidate rules of one connection are handled in delivery order and the
     * latch written by one event is already visible to the next.
     */
    private val connectivityWorker = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "wallflow-connectivity").apply { isDaemon = true }
    }

    /** The registered default-network callback; null while not registered. */
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    /** The dynamic Wi-Fi state / connectivity registration; null while not registered. */
    private var connectivityReceiver: BroadcastReceiver? = null

    /** The dynamic Bluetooth ACL registration; null while not registered. */
    private var bluetoothReceiver: BroadcastReceiver? = null

    /** The 15 s tick clock. */
    private val tickHandler = Handler(Looper.getMainLooper())

    /** True while a tick body is queued / running on [worker]. */
    private val tickInFlight = AtomicBoolean(false)

    /** The delayed self-restart requested from [onTaskRemoved]. */
    private val restartHandler = Handler(Looper.getMainLooper())

    /**
     * The 15 s loop. It re-posts itself *before* doing any work, so a slow,
     * rejected or failing tick can never stop the schedule.
     */
    private val tick = object : Runnable {
        override fun run() {
            try {
                // Re-post first, so a throwing tick body can never stop the loop.
                tickHandler.postDelayed(this, TICK_INTERVAL_MS)
                runTick("interval")
            } catch (error: Throwable) {
                Log.e(TAG, "tick loop failed; the next tick is already queued", error)
                WallflowCrashLog.record(applicationContext, error, "WallflowService.tick")
            }
        }
    }

    /** Restart the keeper [TASK_RESTART_DELAY_MS] after the task was removed. */
    private val restartRunnable = Runnable {
        try {
            startSelf("task-removed")
        } catch (error: Throwable) {
            Log.e(TAG, "delayed restart failed", error)
        }
    }

    override fun onCreate() {
        super.onCreate()
        running = true
        // The channel must exist before the notification is built, and the
        // notification must be posted within 5 s of startForegroundService.
        // Neither step may throw into the platform's service startup.
        try {
            ensureChannel()
        } catch (error: Throwable) {
            Log.e(TAG, "could not ensure the notification channel", error)
            WallflowCrashLog.record(applicationContext, error, "WallflowService.ensureChannel")
        }
        if (!enterForeground()) {
            // enterForeground() already stopped the service; without a
            // notification the OS would kill the process anyway.
            return
        }
        // Hand the dedicated screen thread to the engine before the receiver is
        // registered, so the first ACTION_SCREEN_OFF already uses it.
        try {
            RuleRunner.attachScreenExecutor(screenWorker)
        } catch (error: Throwable) {
            Log.e(TAG, "could not attach the screen worker", error)
            WallflowCrashLog.record(applicationContext, error, "WallflowService.attachScreenExecutor")
        }
        // Registered after the foreground notification so a rejected start does
        // not leave a receiver behind. Each registration is individually
        // guarded: a vendor restriction on one event source must not stop the
        // others (or escape onCreate).
        try {
            registerScreenOffReceiver()
        } catch (error: Throwable) {
            Log.e(TAG, "could not register the screen-off receiver", error)
        }
        // Push the Wi-Fi / Bluetooth triggers instead of waiting for the 15 s
        // tick; every registration is idempotent and verifies its own outcome.
        try {
            registerConnectivityEvents()
        } catch (error: Throwable) {
            Log.e(TAG, "could not register the connectivity events", error)
        }
        try {
            registerBluetoothEvents()
        } catch (error: Throwable) {
            Log.e(TAG, "could not register the bluetooth events", error)
        }
        // Run one tick immediately: after an alarm / sticky restart the due rule
        // is applied now instead of up to 15 s later.
        try {
            startTickLoop(immediate = true)
        } catch (error: Throwable) {
            Log.e(TAG, "could not start the tick loop", error)
        }
        try {
            RuleRunner.record(
                "service=$TAG step=start result=ok tick=${TICK_INTERVAL_MS}ms " +
                    "screenThread=wallflow-screen connectivityThread=wallflow-connectivity"
            )
        } catch (error: Throwable) {
            Log.w(TAG, "could not record the service start", error)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        return try {
            handleStartCommand(intent)
        } catch (error: Throwable) {
            // The platform calls this on the main thread; an escaping exception
            // is a process kill. Record it and keep the service sticky so the
            // schedule can recover on the next start.
            Log.e(TAG, "onStartCommand failed; keeping the service sticky", error)
            WallflowCrashLog.record(applicationContext, error, "WallflowService.onStartCommand")
            try {
                RuleRunner.record(
                    "service=$TAG step=start result=failed detail=${describe(error)}"
                )
            } catch (logError: Throwable) {
                Log.w(TAG, "could not record the failed start", logError)
            }
            START_STICKY
        }
    }

    private fun handleStartCommand(intent: Intent?): Int {
        // A second / sticky start must not race the 5 s deadline: posting the
        // same notification again is a no-op that guarantees the service is in
        // the foreground even when onCreate was reached through a cold start.
        if (!enterForeground()) return START_STICKY

        // Re-assert the dynamic screen registration (screen-off plus the
        // screen-on fastpath) on every start. It is a runtime registration, so it
        // is the first thing lost when the process is rebuilt by a sticky /
        // task-removal restart; a missing one is exactly the "screen-off
        // switching intermittently stops" symptom. Idempotent while the receiver
        // is already registered.
        registerScreenOffReceiver()
        // Same reasoning for the connectivity / Bluetooth registrations: they are
        // runtime objects too, and a keeper that came back must not lose the event
        // paths that make Wi-Fi and Bluetooth fire quickly.
        registerConnectivityEvents()
        registerBluetoothEvents()

        // Every start — a rule alarm, the 1 s task-removal restart, a sticky
        // restart or an app start — reschedules the loop and runs the catch-up
        // tick, so a due rule is applied immediately.
        startTickLoop(immediate = true)

        // The screen-off switch is the one rule kind the tick above cannot cover:
        // a `screen` rule has no clock occurrence. When the process was killed
        // around ACTION_SCREEN_OFF and this start happens while the display is
        // still off (a clock alarm, the task-removal / sticky restart), the pulse
        // is long gone and without this call the missed switch would wait for the
        // next screen-off. [RuleRunner.catchUpScreenOff] deduplicates per off
        // session and refuses to run on an interactive display, so an Activity
        // resume (which also reaches this method through `ensureRunning`) applies
        // nothing: a resumed activity always means the image the user is already
        // looking at, not a behind-their-back switch.
        try {
            RuleRunner.catchUpScreenOff(
                applicationContext,
                when (intent?.action) {
                    ACTION_RESTART -> "alarm-restart"
                    ACTION_START -> "start-request"
                    else -> "sticky-start"
                }
            )
        } catch (error: Throwable) {
            Log.e(TAG, "could not start the screen-off catch-up", error)
        }

        when (intent?.action) {
            ACTION_RESTART -> RuleRunner.record(
                "service=$TAG step=restart result=ok detail=alarm"
            )
            else -> Log.i(TAG, "start command received; tick loop resumed")
        }
        return START_STICKY
    }

    /**
     * Swiping the task away does not stop the schedule owner.
     *
     * A foreground service normally survives the removal of its task, but an OEM
     * cleaner may kill the process right afterwards. Two things are done here:
     *
     *  - an AlarmManager alarm restarts the service after
     *    [TASK_RESTART_DELAY_MS] even if the process is gone (the PendingIntent
     *    delivers a foreground-service start directly, so no receiver is needed),
     *  - a delayed start is requested from the still-running process, which is
     *    the common case and keeps the tick loop uninterrupted.
     *
     * The service is never stopped here while a rule is active; only the last
     * rule being gone stops it (through [RuleScheduler.sync]).
     */
    override fun onTaskRemoved(rootIntent: Intent?) {
        try {
            if (!RuleScheduler.hasActiveRules(applicationContext)) {
                RuleRunner.record("service=$TAG step=task-removed result=stop detail=no-active-rules")
                stopSelf()
            } else {
                RuleScheduler.armServiceRestart(applicationContext, TASK_RESTART_DELAY_MS)
                restartHandler.removeCallbacks(restartRunnable)
                restartHandler.postDelayed(restartRunnable, TASK_RESTART_DELAY_MS)
                RuleRunner.record(
                    "service=$TAG step=task-removed result=kept-alive " +
                        "restartIn=${TASK_RESTART_DELAY_MS}ms"
                )
            }
        } catch (error: Throwable) {
            Log.e(TAG, "task removed: could not keep the schedule alive", error)
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        running = false
        try {
            tickHandler.removeCallbacksAndMessages(null)
            restartHandler.removeCallbacksAndMessages(null)
            // Nothing may keep reading the schedule after the keeper is gone.
            try {
                worker.shutdown()
            } catch (error: Throwable) {
                Log.w(TAG, "could not stop the service worker", error)
            }
            // The process may outlive the service: unhook the screen thread first so
            // a later broadcast uses the fallback rather than a dead executor, then
            // let a running screen job finish before the thread goes away.
            // `shutdown()` is deliberately graceful — never `shutdownNow()` — because
            // the one thing this path must not do is cancel an in-flight `setBitmap`
            // (a screen-off apply costs about a second and the wake may already have
            // come back). It rejects new work and lets the queued apply complete.
            try {
                RuleRunner.detachScreenExecutor(screenWorker)
                screenWorker.shutdown()
            } catch (error: Throwable) {
                Log.w(TAG, "could not stop the screen worker", error)
            }
            // The process may outlive the service: leaving the receiver registered
            // would leak the service instance and keep firing screen rules twice
            // once a new service starts.
            unregisterScreenOffReceiver()
            // Same for the connectivity / Bluetooth registrations, and the callback
            // first: it can still deliver while the receivers are being removed.
            unregisterConnectivityEvents()
            unregisterBluetoothEvents()
            // Nothing may keep evaluating events after the keeper is gone. A queued
            // event finishes on its own; only new ones are refused from here.
            try {
                connectivityWorker.shutdown()
            } catch (error: Throwable) {
                Log.w(TAG, "could not stop the connectivity worker", error)
            }
            // Removes the ongoing notification; the service entry is gone either way.
            try {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } catch (error: Throwable) {
                Log.w(TAG, "could not remove the foreground notification", error)
            }
        } catch (error: Throwable) {
            Log.e(TAG, "service cleanup failed", error)
            WallflowCrashLog.record(applicationContext, error, "WallflowService.onDestroy")
        } finally {
            try {
                super.onDestroy()
            } catch (error: Throwable) {
                Log.w(TAG, "Service.onDestroy failed", error)
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    // ------------------------------------------------------------------- ticks

    /**
     * (Re)start the 15 s loop.
     *
     * [immediate] posts the first tick on the main looper right away (start,
     * alarm, task removal); otherwise the first tick waits one interval. The
     * loop re-posts itself from [tick], so this is only needed to (re)arm it.
     */
    private fun startTickLoop(immediate: Boolean) {
        tickHandler.removeCallbacks(tick)
        if (immediate) {
            tickHandler.post(tick)
        } else {
            tickHandler.postDelayed(tick, TICK_INTERVAL_MS)
        }
    }

    /**
     * Hand one tick to [worker]. [tickInFlight] guarantees ticks never overlap,
     * so a slow wallpaper decode cannot pile up a queue of them.
     */
    private fun runTick(reason: String) {
        if (!tickInFlight.compareAndSet(false, true)) {
            RuleRunner.record(
                "service=$TAG step=tick result=skipped reason=$reason detail=previous-tick-running"
            )
            return
        }
        val queued = submit {
            try {
                val due = RuleScheduler.runServiceTick(applicationContext, reason)
                if (!RuleScheduler.hasActiveRules(applicationContext)) {
                    RuleRunner.record("service=$TAG step=tick result=idle detail=no-active-rules")
                    stopSelf()
                } else if (due > 0) {
                    Log.i(TAG, "tick($reason): fired $due due rule(s)")
                }
            } finally {
                tickInFlight.set(false)
            }
        }
        if (!queued) tickInFlight.set(false)
    }

    /** Queue [block] on [worker]; false when the executor refused it. */
    private fun submit(block: () -> Unit): Boolean = try {
        worker.execute {
            try {
                block()
            } catch (error: Throwable) {
                Log.e(TAG, "service worker task failed", error)
            }
        }
        true
    } catch (error: Throwable) {
        Log.e(TAG, "could not queue a service worker task", error)
        false
    }

    /**
     * Ask for another start from inside the service.
     *
     * Called [TASK_RESTART_DELAY_MS] after the task was removed. Starting a
     * foreground service from a running one is allowed, and the call lands in
     * [onStartCommand], which resumes the tick loop. A refusal is not fatal: the
     * AlarmManager restart armed in [onTaskRemoved] covers a killed process.
     */
    private fun startSelf(reason: String) {
        try {
            if (!RuleScheduler.hasActiveRules(applicationContext)) {
                stopSelf()
                return
            }
            val intent = Intent(applicationContext, WallflowService::class.java)
                .setAction(ACTION_RESTART)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(intent)
            } else {
                startService(intent)
            }
            Log.i(TAG, "restart requested from $reason")
        } catch (error: Throwable) {
            Log.w(TAG, "could not restart the service from $reason", error)
            RuleRunner.record("service=$TAG step=restart result=failed detail=${describe(error)}")
        }
    }

    // -------------------------------------------------------------- foreground

    /**
     * Post (or re-post) the foreground notification.
     *
     * Idempotent and failure-tolerant: a rejected start steps back instead of
     * taking the process with it (without a foreground notification the OS tears
     * the service down, and a `startForegroundService` whose `startForeground`
     * never happened crashes the process with `RemoteServiceException`).
     *
     * Returns true when the service is in the foreground.
     */
    private fun enterForeground(): Boolean {
        if (foreground) return true

        // Two attempts: a missing / rejected notification channel is the most
        // common recoverable failure, and the second attempt uses the fallback
        // channel. Anything else (a revoked FOREGROUND_SERVICE permission, a
        // platform that refuses the type) still fails once and then steps back.
        var attempt = 0
        while (attempt < 2) {
            try {
                ensureChannel()
                val notification = buildNotification()
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                    )
                } else {
                    startForeground(NOTIFICATION_ID, notification)
                }
                foreground = true
                Log.i(TAG, "foreground service started")
                return true
            } catch (error: Throwable) {
                Log.e(TAG, "could not enter the foreground (attempt ${attempt + 1})", error)
                WallflowCrashLog.record(
                    applicationContext,
                    error,
                    "WallflowService.enterForeground"
                )
                if (attempt == 0) {
                    // The retry path: make sure a channel exists even when the
                    // primary one was refused by the OEM / the user.
                    ensureFallbackChannel()
                    attempt += 1
                    continue
                }
                foreground = false
                running = false
                try {
                    RuleRunner.record(
                        "service=$TAG result=foreground-failed detail=${describe(error)}"
                    )
                } catch (recordError: Throwable) {
                    Log.w(TAG, "could not record the foreground failure", recordError)
                }
                try {
                    stopSelf()
                } catch (stopError: Throwable) {
                    Log.w(TAG, "could not stop the service after a failed start", stopError)
                }
                return false
            }
        }
        return false
    }

    /**
     * Listen for `ACTION_SCREEN_OFF` and `ACTION_SCREEN_ON` while the keeper runs.
     *
     * A manifest receiver does not reliably receive SCREEN_OFF on modern Android,
     * so the dynamic registration is the dependable path while the rule keeper is
     * alive; the static declaration in the manifest covers the case where the
     * process was killed. SCREEN_ON is **not** a manifest broadcast at all, so the
     * dynamic registration is the only way to get the fast recovery path
     * ([RuleRunner.SOURCE_SCREEN_ON_FASTPATH]): it joins a screen-off apply that
     * is still running and recovers a switch that never landed. It never rotates
     * on its own. `ACTION_USER_PRESENT` stays static so an unlock still works when
     * the process was killed. Registering both paths for SCREEN_OFF is safe:
     * [RuleRunner] deduplicates the two deliveries of one pulse by its persisted
     * wake slot, so only one wallpaper is applied.
     */
    private fun registerScreenOffReceiver() {
        if (screenOffReceiver != null) return

        val receiver = ScreenOnReceiver()
        val filter = IntentFilter(Intent.ACTION_SCREEN_OFF).apply {
            // The screen-on pulse is only a fastpath for the off apply: it must
            // not reach the rule engine as a trigger, and it is only delivered to
            // a context-registered receiver anyway.
            addAction(Intent.ACTION_SCREEN_ON)
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                // API 33+ requires an explicit export flag for a runtime
                // receiver; it is a system broadcast, so "not exported".
                registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                registerReceiver(receiver, filter)
            }
            screenOffReceiver = receiver
            Log.i(TAG, "screen-off / screen-on receiver registered")
            // Ring buffer too: without this line a "screen-off switching stopped"
            // report cannot tell a missing registration from a missing broadcast.
            RuleRunner.record(
                "service=$TAG step=screen-off-receiver result=registered " +
                    "detail=dynamic actions=screen-off,screen-on"
            )
        } catch (error: Throwable) {
            Log.e(TAG, "could not register the screen-off receiver", error)
            RuleRunner.record(
                "service=$TAG step=screen-off-receiver result=failed " +
                    "detail=${describe(error).take(160)}"
            )
        }
    }

    /** Mirror of [registerScreenOffReceiver]; a no-op when it never registered. */
    private fun unregisterScreenOffReceiver() {
        val receiver = screenOffReceiver ?: return
        screenOffReceiver = null
        try {
            unregisterReceiver(receiver)
        } catch (error: Throwable) {
            // Not registered (or the service is already going away): nothing to do.
            Log.w(TAG, "could not unregister the screen-off receiver", error)
        }
    }

    // -------------------------------------------------- connectivity / bluetooth

    /**
     * Register every **connectivity** event source: the default-network callback
     * and the Wi-Fi state / connectivity broadcast.
     *
     * Both are registered because they cover different moments: the broadcast
     * reports the link going `CONNECTING` → `CONNECTED` (and the disconnect), the
     * NetworkCallback reports the network becoming the device's default one. A
     * rule usually becomes evaluable at one of the two, and [RuleRunner] dedupes
     * the duplicate delivery of one connection by its persisted latch, so
     * registering both cannot apply twice. Idempotent: [onStartCommand] calls it
     * on every start, and the one-time state lives in [networkCallback] /
     * [connectivityReceiver].
     */
    private fun registerConnectivityEvents() {
        registerNetworkCallback()
        registerConnectivityReceiver()
    }

    /**
     * Ask [ConnectivityManager] for the default-network changes.
     *
     * `registerDefaultNetworkCallback` is API 24+ (the app's `minSdk`) and needs
     * `ACCESS_NETWORK_STATE`, which the manifest declares. The callback fires on
     * the system's connectivity thread, so it only **hands the event to**
     * [connectivityWorker]; the SSID read and the wallpaper write never run
     * there.
     */
    private fun registerNetworkCallback() {
        if (networkCallback != null) return
        val manager = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        if (manager == null) {
            RuleRunner.record(
                "service=$TAG step=network-callback result=failed detail=no-ConnectivityManager"
            )
            return
        }
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                try {
                    evaluateWifi("network-available")
                } catch (error: Throwable) {
                    Log.e(TAG, "network-available callback failed", error)
                    WallflowCrashLog.record(
                        applicationContext,
                        error,
                        "WallflowService.onAvailable"
                    )
                }
            }

            override fun onLost(network: Network) {
                try {
                    evaluateWifi("network-lost")
                } catch (error: Throwable) {
                    Log.e(TAG, "network-lost callback failed", error)
                    WallflowCrashLog.record(
                        applicationContext,
                        error,
                        "WallflowService.onLost"
                    )
                }
            }
        }
        try {
            manager.registerDefaultNetworkCallback(callback)
            networkCallback = callback
            Log.i(TAG, "default-network callback registered")
            RuleRunner.record(
                "service=$TAG step=network-callback result=registered " +
                    "detail=default-network"
            )
        } catch (error: Throwable) {
            // A missing ACCESS_NETWORK_STATE / an OEM restriction: the 15 s tick
            // still evaluates wifi rules, so this is a latency loss, not a loss
            // of the trigger. Record the exact reason instead of failing the
            // service start.
            Log.e(TAG, "could not register the default-network callback", error)
            RuleRunner.record(
                "service=$TAG step=network-callback result=failed " +
                    "detail=${describe(error).take(160)}"
            )
        }
    }

    /**
     * Listen for `NETWORK_STATE_CHANGED_ACTION` and `CONNECTIVITY_ACTION` while
     * the keeper runs.
     *
     * `CONNECTIVITY_ACTION` is deprecated for manifest receivers, but a
     * context-registered receiver still gets it on every release, and it is the
     * broadcast that precedes the NetworkCallback on some OEM builds. The action
     * is only logged for the transcript — the rule evaluation always re-reads the
     * live SSID in [RuleRunner.evaluateWifiEvent].
     */
    @Suppress("DEPRECATION")
    private fun registerConnectivityReceiver() {
        if (connectivityReceiver != null) return
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                try {
                    evaluateWifi(intent?.action ?: "connectivity-broadcast")
                } catch (error: Throwable) {
                    // A broadcast receiver must never throw: the system counts it
                    // as a failed delivery and can kill the process.
                    Log.e(TAG, "connectivity broadcast failed", error)
                    WallflowCrashLog.record(
                        applicationContext,
                        error,
                        "WallflowService.connectivityReceiver"
                    )
                }
            }
        }
        val filter = IntentFilter().apply {
            addAction(WifiManager.NETWORK_STATE_CHANGED_ACTION)
            addAction(ConnectivityManager.CONNECTIVITY_ACTION)
        }
        try {
            registerSystemReceiver(receiver, filter)
            connectivityReceiver = receiver
            Log.i(TAG, "connectivity receiver registered")
            RuleRunner.record(
                "service=$TAG step=connectivity-receiver result=registered " +
                    "detail=network-state-changed,connectivity"
            )
        } catch (error: Throwable) {
            Log.e(TAG, "could not register the connectivity receiver", error)
            RuleRunner.record(
                "service=$TAG step=connectivity-receiver result=failed " +
                    "detail=${describe(error).take(160)}"
            )
        }
    }

    /**
     * Listen for `ACTION_ACL_CONNECTED` / `ACTION_ACL_DISCONNECTED`, the only
     * native signal a `bluetooth` rule can be driven from.
     *
     * The device name is read in [onReceive] because the `BluetoothDevice` is
     * only available from the intent; on API 31+ that read needs the runtime
     * `BLUETOOTH_CONNECT` grant, so a refusal degrades to the address (the rule
     * then does not match a configured name — never a guess). The evaluation
     * itself runs on [connectivityWorker].
     */
    private fun registerBluetoothEvents() {
        if (bluetoothReceiver != null) return
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                try {
                    val action = intent?.action ?: return
                    val connected = when (action) {
                        BluetoothDevice.ACTION_ACL_CONNECTED -> true
                        BluetoothDevice.ACTION_ACL_DISCONNECTED -> false
                        else -> return
                    }
                    val device = bluetoothDeviceFrom(intent)
                    val (name, address) = bluetoothIdentity(device)
                    evaluateBluetooth(name, address, connected, action)
                } catch (error: Throwable) {
                    // A Bluetooth broadcast must never kill the process, not even
                    // when a vendor extra cannot be parsed.
                    Log.e(TAG, "bluetooth broadcast failed", error)
                    WallflowCrashLog.record(
                        applicationContext,
                        error,
                        "WallflowService.bluetoothReceiver"
                    )
                }
            }
        }
        val filter = IntentFilter().apply {
            addAction(BluetoothDevice.ACTION_ACL_CONNECTED)
            addAction(BluetoothDevice.ACTION_ACL_DISCONNECTED)
        }
        try {
            registerSystemReceiver(receiver, filter)
            bluetoothReceiver = receiver
            Log.i(TAG, "bluetooth ACL receiver registered")
            RuleRunner.record(
                "service=$TAG step=bluetooth-receiver result=registered " +
                    "detail=acl-connected,acl-disconnected"
            )
        } catch (error: Throwable) {
            Log.e(TAG, "could not register the bluetooth ACL receiver", error)
            RuleRunner.record(
                "service=$TAG step=bluetooth-receiver result=failed " +
                    "detail=${describe(error).take(160)}"
            )
        }
    }

    /**
     * Register a **system** broadcast receiver with the correct export flag.
     *
     * API 33+ requires an explicit flag for a runtime receiver; every broadcast
     * registered here is sent by the platform, and `RECEIVER_NOT_EXPORTED` is the
     * documented choice for that (the system is still allowed to deliver), which
     * is also what [registerScreenOffReceiver] uses.
     */
    private fun registerSystemReceiver(receiver: BroadcastReceiver, filter: IntentFilter) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            registerReceiver(receiver, filter)
        }
    }

    /** Remove the NetworkCallback and the connectivity receiver again. */
    private fun unregisterConnectivityEvents() {
        val manager = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        val callback = networkCallback
        networkCallback = null
        if (callback != null) {
            try {
                manager?.unregisterNetworkCallback(callback)
            } catch (error: Throwable) {
                // Not registered (or already gone): nothing to do.
                Log.w(TAG, "could not unregister the network callback", error)
            }
        }
        val receiver = connectivityReceiver ?: return
        connectivityReceiver = null
        try {
            unregisterReceiver(receiver)
        } catch (error: Throwable) {
            Log.w(TAG, "could not unregister the connectivity receiver", error)
        }
    }

    /** Remove the Bluetooth ACL receiver again. */
    private fun unregisterBluetoothEvents() {
        val receiver = bluetoothReceiver ?: return
        bluetoothReceiver = null
        try {
            unregisterReceiver(receiver)
        } catch (error: Throwable) {
            Log.w(TAG, "could not unregister the bluetooth ACL receiver", error)
        }
    }

    /**
     * Evaluate the `wifi` rules on the connectivity worker.
     *
     * [reason] is only logged; the SSID is always re-read by
     * [RuleRunner.evaluateWifiEvent] at evaluation time, because the broadcast /
     * callback can describe an intermediate state by the time the work runs.
     * Returns false when the worker refused the job (the service is going away).
     */
    private fun evaluateWifi(reason: String): Boolean = submitConnectivity {
        RuleRunner.evaluateWifiEvent(applicationContext, reason)
        Unit
    }

    /** Evaluate the `bluetooth` rules on the connectivity worker. */
    private fun evaluateBluetooth(
        name: String?,
        address: String?,
        connected: Boolean,
        reason: String
    ): Boolean = submitConnectivity {
        RuleRunner.evaluateBluetoothEvent(
            context = applicationContext,
            deviceName = name,
            deviceAddress = address,
            connected = connected,
            reason = reason
        )
        Unit
    }

    /**
     * Queue [block] on [connectivityWorker]; false when the executor refused it.
     *
     * A failure is only logged: these are best-effort push paths, and the 15 s
     * tick still evaluates the same rule.
     */
    private fun submitConnectivity(block: () -> Unit): Boolean {
        if (connectivityWorker.isShutdown) return false
        return try {
            connectivityWorker.execute {
                try {
                    block()
                } catch (error: Throwable) {
                    Log.e(TAG, "connectivity worker task failed", error)
                }
            }
            true
        } catch (error: Throwable) {
            Log.e(TAG, "could not queue a connectivity evaluation", error)
            false
        }
    }

    /** The `BluetoothDevice` of an ACL intent, across the API 33 parcelable change. */
    @Suppress("DEPRECATION")
    private fun bluetoothDeviceFrom(intent: Intent): BluetoothDevice? = try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java)
        } else {
            intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE)
        }
    } catch (error: Throwable) {
        Log.w(TAG, "could not read the bluetooth device from the ACL broadcast", error)
        null
    }

    /**
     * The name and address of [device], each best-effort.
     *
     * API 31+ refuses `BluetoothDevice.getName()` / `getAddress()` without the
     * runtime `BLUETOOTH_CONNECT` grant (`SecurityException`); a refusal leaves
     * that half null so the caller can fall back to the other one instead of
     * dropping the event.
     */
    private fun bluetoothIdentity(device: BluetoothDevice?): Pair<String?, String?> {
        if (device == null) return null to null
        val name = try {
            device.name
        } catch (error: Throwable) {
            Log.w(TAG, "could not read the bluetooth device name", error)
            null
        }
        val address = try {
            device.address
        } catch (error: Throwable) {
            Log.w(TAG, "could not read the bluetooth device address", error)
            null
        }
        return name to address
    }

    // ------------------------------------------------------------- notification

    /**
     * Ensure a low-importance channel exists: the notification is a status
     * line, not an alert.
     *
     * Never throws: an OEM that refuses `createNotificationChannel` is retried
     * with [FALLBACK_CHANNEL_ID], and the active id is stored in
     * [notificationChannelId] so [buildNotification] names a channel the
     * NotificationManager actually accepted.
     */
    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return

        val manager = try {
            getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        } catch (error: Throwable) {
            Log.e(TAG, "could not read the NotificationManager", error)
            null
        } ?: return

        try {
            if (manager.getNotificationChannel(CHANNEL_ID) == null) {
                manager.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_ID,
                        "壁纸规则后台运行",
                        NotificationManager.IMPORTANCE_LOW
                    ).apply {
                        description = "前台服务每 15 秒检查一次规则，应用被划掉后仍会切换壁纸"
                        setShowBadge(false)
                        enableVibration(false)
                    }
                )
            }
            if (manager.getNotificationChannel(CHANNEL_ID) != null) {
                notificationChannelId = CHANNEL_ID
                return
            }
        } catch (error: Throwable) {
            Log.e(TAG, "could not create the primary notification channel", error)
            WallflowCrashLog.record(applicationContext, error, "WallflowService.ensureChannel")
        }

        // The primary channel was refused: try the fallback once.
        ensureFallbackChannel(manager)
    }

    /** Retry the channel creation under a different id; never throws. */
    private fun ensureFallbackChannel(manager: NotificationManager? = null) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        if (notificationChannelId == FALLBACK_CHANNEL_ID) return

        val service = manager ?: try {
            getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        } catch (error: Throwable) {
            Log.e(TAG, "could not read the NotificationManager for the fallback channel", error)
            null
        } ?: return

        try {
            if (service.getNotificationChannel(FALLBACK_CHANNEL_ID) == null) {
                service.createNotificationChannel(
                    NotificationChannel(
                        FALLBACK_CHANNEL_ID,
                        "壁纸规则后台运行（兼容）",
                        NotificationManager.IMPORTANCE_LOW
                    ).apply {
                        description = "前台服务每 15 秒检查一次规则，应用被划掉后仍会切换壁纸"
                        setShowBadge(false)
                        enableVibration(false)
                    }
                )
            }
            if (service.getNotificationChannel(FALLBACK_CHANNEL_ID) != null) {
                notificationChannelId = FALLBACK_CHANNEL_ID
                Log.i(TAG, "using the fallback notification channel")
            }
        } catch (error: Throwable) {
            Log.e(TAG, "could not create the fallback notification channel", error)
            WallflowCrashLog.record(
                applicationContext,
                error,
                "WallflowService.ensureFallbackChannel"
            )
        }
    }

    private fun buildNotification(): Notification {
        val openApp = PendingIntent.getActivity(
            this,
            OPEN_APP_REQUEST_CODE,
            Intent(this, MainActivity::class.java)
                .setAction(Intent.ACTION_MAIN)
                .addCategory(Intent.CATEGORY_LAUNCHER)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, notificationChannelId)
        } else {
            Notification.Builder(this)
        }
        return builder
            .setSmallIcon(android.R.drawable.ic_menu_gallery)
            .setContentTitle("壁纸规则")
            .setContentText("每 15 秒检查一次计划，定时切换壁纸正在后台运行")
            .setContentIntent(openApp)
            .setOngoing(true)
            .setShowWhen(false)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setPriority(Notification.PRIORITY_LOW)
            .build()
    }

    companion object {
        private const val TAG = "WallflowService"
        private const val CHANNEL_ID = "wallflow_rules"

        /** Used only when the OEM refuses to create [CHANNEL_ID]. */
        private const val FALLBACK_CHANNEL_ID = "wallflow_rules_fallback"
        private const val NOTIFICATION_ID = 0x574C
        private const val OPEN_APP_REQUEST_CODE = 0x574C

        /**
         * The service tick. The UI's shortest interval is one minute, so a 15 s
         * scan is never more than a quarter-interval behind a due rule, while a
         * prefs read is cheap enough to run on every tick.
         */
        const val TICK_INTERVAL_MS = 15_000L

        /** Delay of the self-restart requested after the task was swiped away. */
        const val TASK_RESTART_DELAY_MS = 1_000L

        /** Action of the AlarmManager / self restart; delivered to [onStartCommand]. */
        const val ACTION_RESTART = "com.wallflow.action.SERVICE_RESTART"

        /** Action of a plain start (the app / a rule alarm asking for the keeper). */
        private const val ACTION_START = "com.wallflow.action.SERVICE_START"

        /** True between [onCreate] and [onDestroy]; avoids redundant start calls. */
        @Volatile
        private var running = false

        /** Whether the keeper is currently alive in this process. */
        fun isRunning(): Boolean = running

        /**
         * Start the keeper only while at least one rule is active.
         *
         * This is the "ensure" half used by [MainActivity.onCreate],
         * [MainApplication.onCreate] (through [RuleScheduler.onAppStart]) and every
         * scheduler sync: it reads the persisted rule set first, so an app with no
         * rules never leaves a notification behind.
         *
         * Returns true when the service is / was asked to run.
         */
        fun ensureRunning(context: Context): Boolean {
            return try {
                val appContext = context.applicationContext
                if (RuleScheduler.hasActiveRules(appContext)) start(appContext) else false
            } catch (error: Throwable) {
                Log.e(TAG, "could not inspect the rule set before starting", error)
                WallflowCrashLog.record(context, error, "WallflowService.ensureRunning")
                false
            }
        }

        /**
         * Start the keeper while at least one rule is active, stop it as soon as
         * the last rule is gone. Safe to call from anywhere: every schedule /
         * restore / cancel goes through here.
         */
        fun sync(context: Context) {
            try {
                val appContext = context.applicationContext
                if (RuleScheduler.hasActiveRules(appContext)) {
                    start(appContext)
                } else {
                    stop(appContext)
                }
            } catch (error: Throwable) {
                Log.e(TAG, "could not sync the keep-alive service", error)
                WallflowCrashLog.record(context, error, "WallflowService.sync")
            }
        }

        /**
         * Begin the foreground service.
         *
         * On API 31+ starting a foreground service from the background is refused
         * by the OS with `ForegroundServiceStartNotAllowedException`. That is
         * expected and harmless: the next foreground visit, rule alarm or boot is
         * exempt and retries. The catch checks the exception by class name instead
         * of naming the API 31 type, so a pre-31 device never has to resolve a
         * class it does not have.
         *
         * Returns true when a start was requested.
         */
        fun start(context: Context): Boolean {
            val appContext = context.applicationContext
            if (running) return true
            val intent = Intent(appContext, WallflowService::class.java).setAction(ACTION_START)
            return try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    appContext.startForegroundService(intent)
                } else {
                    appContext.startService(intent)
                }
                running = true
                Log.i(TAG, "foreground service start requested")
                true
            } catch (error: Throwable) {
                running = false
                try {
                    if (isForegroundStartRefused(error)) {
                        // Background start refused (API 31+): not an error, the next
                        // foreground visit / alarm / boot retries.
                        Log.w(TAG, "background foreground-service start refused", error)
                        RuleRunner.record(
                            "service=$TAG result=start-refused " +
                                "detail=ForegroundServiceStartNotAllowedException"
                        )
                    } else {
                        Log.w(TAG, "could not start the keep-alive service", error)
                        WallflowCrashLog.record(appContext, error, "WallflowService.start")
                        RuleRunner.record(
                            "service=$TAG result=start-failed detail=${error.javaClass.simpleName}"
                        )
                    }
                } catch (logError: Throwable) {
                    Log.w(TAG, "could not record the failed service start", logError)
                }
                false
            }
        }

        /** Stop the keeper; no-op when it is not running. */
        fun stop(context: Context) {
            if (!running) return
            running = false
            val appContext = context.applicationContext
            try {
                appContext.stopService(Intent(appContext, WallflowService::class.java))
            } catch (error: Throwable) {
                Log.w(TAG, "could not stop the keep-alive service", error)
            }
        }

        /**
         * True when [error] is (or wraps) the platform's
         * `android.app.ForegroundServiceStartNotAllowedException` (API 31+).
         *
         * The type is matched by name on purpose: a direct `catch` clause naming
         * an API 31 class would make every pre-31 device resolve a class it does
         * not ship.
         */
        private fun isForegroundStartRefused(error: Throwable): Boolean {
            var current: Throwable? = error
            var guard = 0
            while (current != null && guard < 8) {
                if (current.javaClass.name.endsWith("ForegroundServiceStartNotAllowedException")) {
                    return true
                }
                current = current.cause
                guard += 1
            }
            return false
        }

        /** The most useful one-line description of a failure. */
        private fun describe(error: Throwable): String {
            val detail = error.message?.trim().orEmpty()
            return if (detail.isEmpty()) error.javaClass.simpleName else detail
        }
    }
}
