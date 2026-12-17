package com.wallflow

import android.app.Activity
import android.app.ActivityManager
import android.app.AlarmManager
import android.app.WallpaperInfo
import android.app.WallpaperManager
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.media.MediaMetadataRetriever
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.provider.Settings
import android.util.Base64
import android.util.DisplayMetrics
import android.util.Log
import android.view.WindowManager
import androidx.annotation.RequiresApi
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.ReadableType
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.zip.ZipEntry
import java.util.zip.ZipFile
import java.util.zip.ZipOutputStream
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Writes a wallpaper the user already framed in the app. The remembered framing
 * (pinch scale + pan offset) is baked into a screen-sized bitmap here, so every
 * entry point — the preview, the home shuffle or a scheduled rule — can apply
 * exactly what the preview showed.
 *
 * The bitmap is centre-covered first, which is what the WebView build had to
 * learn the hard way: setBitmap otherwise anchors to the left edge.
 */
class WallpaperModule(private val context: ReactApplicationContext) :
    ReactContextBaseJavaModule(context) {

    override fun getName() = "WallpaperModule"

    /**
     * The promise of an import that is waiting on the document picker. Android
     * answers `startActivityForResult` asynchronously on the UI thread, after
     * this module's method has already returned, so the promise is parked here
     * until [finishImport] resolves or rejects it.
     */
    private var pendingImport: Promise? = null

    /**
     * Whether the parked picker answers with the extracted archive map
     * ([importBackupArchive]) or the legacy JSON text ([importBackupZip]).
     */
    private var pendingZipExtractsMedia = false

    /**
     * When the live-wallpaper picker was opened, in epoch millis; `0` means no
     * pick is outstanding.
     *
     * Android gives an app no way to select a `WallpaperService` on its own, so
     * the user has to confirm WallFlow in the system picker. The picker often
     * delivers no `onActivityResult` (it is a separate task that simply closes),
     * so the return is detected on the app's next `onResume`. This stamp is what
     * tells that resume apart from every ordinary one, and it is cleared the
     * moment the return is handled exactly once.
     */
    private var livePickOpenedAt = 0L

    /** Delayed "the picker came back" check when a resume arrives too fast. */
    private var livePickCheck: Runnable? = null

    /** Main thread, because activity / lifecycle callbacks all arrive there. */
    private val mainHandler = Handler(Looper.getMainLooper())

    /**
     * Document-picker results are delivered to the React context, not to the
     * module, so the module registers one listener for the whole lifetime of
     * the bridge. It ignores every request code but [REQUEST_OPEN_BACKUP],
     * [REQUEST_OPEN_BACKUP_ZIP] and [REQUEST_LIVE_WALLPAPER].
     */
    private val activityListener = object : BaseActivityEventListener() {
        override fun onActivityResult(
            activity: Activity,
            requestCode: Int,
            resultCode: Int,
            data: Intent?
        ) {
            try {
                when (requestCode) {
                    REQUEST_OPEN_BACKUP -> finishImport(resultCode, data)
                    REQUEST_OPEN_BACKUP_ZIP -> finishZipImport(resultCode, data)
                    REQUEST_LIVE_WALLPAPER -> handleLivePickerResult(resultCode)
                }
            } catch (error: Throwable) {
                // This runs inside the Activity's onActivityResult: an escaping
                // exception is an app crash, so a broken picker result is only
                // reported and the pending import is settled as cancelled.
                Log.e(TAG, "activity result $requestCode could not be handled", error)
                WallflowCrashLog.record(
                    context,
                    error,
                    "WallpaperModule.onActivityResult"
                )
                settle {
                    val pending = pendingImport
                    pendingImport = null
                    pendingZipExtractsMedia = false
                    pending?.resolve("")
                }
            }
        }
    }

    /**
     * The resume half of the picker-return callback.
     *
     * The live-wallpaper preview lives in the system's own task, so confirming
     * or cancelling it brings *this* activity back to the foreground — that
     * resume, not a result code, is the reliable signal. Every ordinary resume
     * is ignored: [livePickOpenedAt] is only set by
     * [openLiveWallpaperPicker].
     */
    private val lifecycleListener = object : LifecycleEventListener {
        override fun onHostResume() {
            try {
                onAppResumed()
            } catch (error: Throwable) {
                // A picker-return check must never crash the Activity resume.
                Log.e(TAG, "could not handle the app resume", error)
                WallflowCrashLog.record(context, error, "WallpaperModule.onHostResume")
            }
        }

        override fun onHostPause() = Unit

        override fun onHostDestroy() = Unit
    }

    init {
        try {
            context.addActivityEventListener(activityListener)
            context.addLifecycleEventListener(lifecycleListener)
        } catch (error: Throwable) {
            // A torn-down bridge must not crash module construction.
            Log.e(TAG, "could not register the activity / lifecycle listeners", error)
        }
        // The background engine (RuleRunner) runs with or without the bridge and
        // can only reach JS through this holder: publish it while the runtime is
        // alive, so a write done by an alarm / screen broadcast is pushed to the
        // store as a device event ([emitApplied]).
        setReactContext(context)
    }

    /** Unregisters the listener and settles a picker left open by a reload. */
    override fun invalidate() {
        context.removeActivityEventListener(activityListener)
        context.removeLifecycleEventListener(lifecycleListener)
        mainHandler.removeCallbacksAndMessages(null)
        livePickCheck = null
        livePickOpenedAt = 0L
        pendingZipExtractsMedia = false
        // A reload replaces the module: do not leave a dead context behind, and
        // never drop the one a newer module already installed.
        clearReactContext(context)
        pendingImport?.let { promise ->
            pendingImport = null
            // The bridge may already be torn down: a late settle must not throw.
            runCatching { promise.reject("E_BACKUP_CANCELLED", "导入已取消") }
        }
        super.invalidate()
    }

    /**
     * The original three-argument form, kept for callers with no framing to
     * apply: an untouched photo (1×, no offset).
     *
     * React Native allows only one @ReactMethod per name, so the five-argument
     * form below is what the bridge exposes; this overload is the Kotlin
     * shorthand for the untouched framing.
     */
    fun setWallpaper(source: String, target: String, promise: Promise) {
        setWallpaper(source, target, 1.0, 0.0, 0.0, promise)
    }

    /**
     * Decodes [source], centre-covers it into a screen-sized bitmap, scales it
     * about the centre, shifts it by the remembered offset (both offsets are dp
     * from the preview, so the display density turns them into px), clips to the
     * screen and writes the result with the requested wallpaper flags.
     */
    @ReactMethod
    fun setWallpaper(
        source: String,
        target: String,
        scale: Double,
        offsetX: Double,
        offsetY: Double,
        promise: Promise
    ) {
        val trimmed = source.trim()
        if (trimmed.isEmpty()) {
            promise.reject("E_WALLPAPER_SOURCE", "壁纸地址为空，无法写入")
            return
        }

        try {
            val decoded = loadBitmap(trimmed)
            try {
                val manager = WallpaperManager.getInstance(context)
                // Cut the bitmap to the whole display, not to the app window:
                // displayMetrics can exclude the navigation bar, and an image
                // smaller than the display is what an OEM launcher (ColorOS)
                // answers with its own crop / zoom on the lock screen. No margin
                // is ever added around the photo.
                val size = exactWallpaperSize(context)
                // the preview's framing is in dp; the wallpaper is in screen pixels
                val density = context.resources.displayMetrics.density.toDouble()
                val framed = frame(
                    decoded,
                    size.width,
                    size.height,
                    scale,
                    offsetX * density,
                    offsetY * density
                )

                // "both" is one setBitmap call carrying both flags: two separate
                // writes would let the OEM crop the lock copy differently.
                val flag = wallpaperFlags(target)
                // Declare the exact size we drew for and disable parallax before
                // the bitmap is handed over, so the OEM does not re-crop it.
                hintExactWallpaper(manager, size)
                try {
                    manager.setBitmap(framed, null, true, flag)
                } finally {
                    framed.recycle()
                }
            } finally {
                decoded.recycle()
            }
            promise.resolve(true)
        } catch (error: WallpaperSourceException) {
            // The image itself could not be read / decoded: tell JS which URI
            // scheme failed and why, instead of a generic "write failed".
            Log.e(TAG, "could not load wallpaper (${error.scheme})", error)
            promise.reject(
                "E_WALLPAPER_SOURCE",
                error.message ?: "无法读取壁纸（${error.scheme}）",
                error
            )
        } catch (error: SecurityException) {
            Log.e(TAG, "wallpaper permission denied", error)
            promise.reject("E_WALLPAPER_PERMISSION", "没有写入壁纸的权限：${describe(error)}", error)
        } catch (error: IOException) {
            Log.e(TAG, "could not write wallpaper", error)
            promise.reject("E_WALLPAPER_WRITE", "写入壁纸失败：${describe(error)}", error)
        } catch (error: Exception) {
            Log.e(TAG, "setWallpaper failed", error)
            promise.reject("E_WALLPAPER", "写入壁纸失败：${describe(error)}", error)
        } catch (error: OutOfMemoryError) {
            Log.e(TAG, "wallpaper bitmap too large", error)
            promise.reject("E_WALLPAPER_MEMORY", "图片过大，无法写入壁纸")
        } catch (error: Throwable) {
            // Last line of defence: no Throwable may escape a ReactMethod.
            Log.e(TAG, "setWallpaper failed", error)
            WallflowCrashLog.record(context, error, "WallpaperModule.setWallpaper")
            settle { promise.reject("E_WALLPAPER", "写入壁纸失败：${describe(error)}", error) }
        }
    }

    /**
     * What this build can promise about wallpaper writes, for the in-app
     * explanation screen (JS reaches it as
     * `NativeModules.WallpaperModule.getWallpaperSupport()`):
     *
     *  - `exactSize` — the display's pixel size, the same value the writer cuts
     *    the bitmap to and hands to `suggestDesiredDimensions`, so the launcher
     *    has nothing left to crop or zoom.
     *  - `dualLock` — one `setBitmap(..., FLAG_SYSTEM or FLAG_LOCK)` call writes
     *    the home and lock surfaces together; `minSdkVersion 24` guarantees
     *    `FLAG_LOCK` exists on every device this app installs on.
     */
    @ReactMethod
    fun getWallpaperSupport(promise: Promise) {
        try {
            val size = exactWallpaperSize(context)
            val support = Arguments.createMap()
            val exact = Arguments.createMap()
            exact.putInt("w", size.width)
            exact.putInt("h", size.height)
            support.putMap("exactSize", exact)
            support.putBoolean("dualLock", true)
            promise.resolve(support)
        } catch (error: Throwable) {
            Log.e(TAG, "getWallpaperSupport failed", error)
            promise.reject(
                "E_WALLPAPER_SUPPORT",
                "无法读取壁纸支持信息：${describe(error)}",
                error
            )
        }
    }

    /**
     * Replaces the background schedule with [json]: an array of
     * `{ id, triggerAt, intervalMinutes, mode, target, ids, uris, framing }`
     * entries built by `src/native/rules.ts`. Every entry is persisted for
     * [RuleAlarmReceiver]; rules missing from the array are cancelled, which is
     * how deleting or disabling a rule stops its alarm.
     *
     * A `parallax` entry is **not** armed at all. The 光栅 rule has no time and
     * no weekday config any more: it is event driven, and the event is this very
     * push (which runs on app start and on every rule / wallpaper change). Such
     * an entry is applied right here through
     * [RuleRunner.applyParallax] — the payload is handed over directly, so it
     * does not depend on the scheduler store this method is about to prune.
     * Nothing in this path can open the system live-wallpaper picker: the engine
     * is bound directly, and a refusal leaves the current wallpaper in place.
     */
    @ReactMethod
    fun syncRules(json: String, promise: Promise) {
        try {
            val entries = JSONArray(json)
            val keep = mutableSetOf<String>()
            val parallax = mutableListOf<Pair<String, String>>()
            var scheduled = 0

            for (index in 0 until entries.length()) {
                val entry = entries.optJSONObject(index) ?: continue
                val ruleId = entry.optString("id")
                if (ruleId.isEmpty()) continue

                if (isParallaxEntry(entry)) {
                    // Event driven: no alarm, no service tick, no slot. Apply it
                    // now and let the next sync keep it applied.
                    parallax.add(ruleId to entry.toString())
                    continue
                }

                val intervalMinutes = entry.optLong("intervalMinutes", 0L)
                val intervalMillis = if (intervalMinutes > 0L) intervalMinutes * 60_000L else 0L
                try {
                    RuleScheduler.schedule(
                        context,
                        ruleId,
                        entry.optLong("triggerAt", 0L),
                        intervalMillis,
                        entry.toString()
                    )
                    keep.add(ruleId)
                    scheduled += 1
                } catch (error: Exception) {
                    // One broken rule must not stop the others from being armed.
                    Log.e(RULE_TAG, "could not schedule rule $ruleId", error)
                }
            }

            // Drop the alarm a previous build may have armed for a parallax rule
            // (and any rule the push no longer contains). The parallax payload
            // itself is not persisted here, so it must have been captured above.
            RuleScheduler.cancelAllExcept(context, keep)

            parallax.forEach { (ruleId, payload) ->
                Log.i(
                    RULE_TAG,
                    "syncRules: parallax rule $ruleId is event driven; applying without an alarm"
                )
                RuleRunner.applyParallax(context, ruleId, payload)
            }

            // The service is the schedule owner: make sure it is running now
            // that at least one clock / event rule may be active. A parallax-only
            // push needs no keeper — its apply just happened above.
            if (scheduled > 0) WallflowService.ensureRunning(context)
            Log.i(
                RULE_TAG,
                "syncRules armed $scheduled rule(s), applied ${parallax.size} parallax rule(s)"
            )
            promise.resolve(true)
        } catch (error: Throwable) {
            Log.e(RULE_TAG, "syncRules failed", error)
            promise.reject("E_SYNC_RULES", error.message ?: "syncRules failed")
        }
    }

    /**
     * Whether a pushed entry is the 光栅 (parallax) rule. The normaliser accepts
     * the trigger under the same keys `RuleRunner.triggerOf` understands, so a
     * payload whose shape moved cannot silently turn a parallax rule into a
     * scheduled still-image one.
     */
    private fun isParallaxEntry(entry: JSONObject): Boolean {
        val direct = entry.optString("trigger", "").trim()
        if (direct.isNotEmpty()) return direct == "parallax"
        val nested = entry.optJSONObject("config")?.optString("trigger", "").orEmpty().trim()
        return nested == "parallax"
    }

    /** Cancels one rule's alarm and forgets its persisted state. */
    @ReactMethod
    fun cancelRule(ruleId: String, promise: Promise) {
        try {
            RuleScheduler.cancel(context, ruleId)
            // The scheduler stops the keeper itself once the last rule is gone;
            // this only makes "no rules -> no service" explicit here too.
            WallflowService.sync(context)
            promise.resolve(true)
        } catch (error: Throwable) {
            Log.e("WallflowRule", "cancelRule failed for $ruleId", error)
            promise.reject("E_CANCEL_RULE", error.message ?: "cancelRule failed")
        }
    }

    /**
     * What the native scheduler really has persisted, for the test / Logs screen:
     *
     * ```
     * [{ id, trigger, nextAt, intervalMinutes, active, lastAppliedId }, …]
     * ```
     *
     * `nextAt` is the epoch-millis fire time stored for the rule (0 for an
     * `screen` / `unlock` rule, which has no alarm), `intervalMinutes` its
     * repeat interval, `active` whether the scheduler still has it at all and
     * `lastAppliedId` the id of the image the native runner applied last ("" when
     * it never applied one). The answer is read from the `wallflow_rules` /
     * `wallflow_rotation` SharedPreferences — not from a copy JS pushed — so it
     * shows what will actually fire after a restart, and which image is really on
     * the wallpaper right now.
     *
     * The `at` / `interval` aliases are the millis-shaped fields
     * `src/native/rules.ts` already reads; both views describe the same values.
     *
     * Never rejects: an unreadable store resolves an empty array, which is also
     * the honest answer when no rule was ever pushed.
     */
    @ReactMethod
    fun getScheduledRules(promise: Promise) {
        try {
            val array = Arguments.createArray()
            RuleScheduler.ruleReports(context).forEach { rule ->
                val entry = Arguments.createMap()
                entry.putString("id", rule.id)
                entry.putString("trigger", rule.trigger)
                entry.putDouble("nextAt", rule.nextAt.toDouble())
                entry.putDouble("intervalMinutes", rule.intervalMinutes.toDouble())
                entry.putBoolean("active", rule.active)
                // The image the native runner applied last: this is the rotation
                // state the UI shows, and it is what the next switch continues
                // after — it is never sent back by JS.
                entry.putString("lastAppliedId", rule.lastAppliedId)
                // millis-shaped aliases for the existing JS reader
                entry.putDouble("at", rule.nextAt.toDouble())
                entry.putDouble("interval", (rule.intervalMinutes * MINUTE_MS).toDouble())
                array.pushMap(entry)
            }
            promise.resolve(array)
        } catch (error: Throwable) {
            Log.e("WallflowRule", "getScheduledRules failed", error)
            promise.resolve(Arguments.createArray())
        }
    }

    /**
     * The background engine's last [RULE_LOG_LIMIT] lines, newest last: the
     * `step=tick` decisions of the 15 s [WallflowService] loop, one `step=…` line
     * per pipeline stage (tick / alarm received, slot or gate rejected / accepted,
     * decode start / ok / failed, `setBitmap` ok / failed) plus the `result=…`
     * summary of each attempt. This is the in-process ring buffer of
     * [RuleRunner], so it holds what happened while no JS runtime was alive —
     * including the ticks that prove the service is still driving the schedule.
     *
     * Newest last means a tail reads like a transcript; the last line is the most
     * recent step. Never rejects: an empty buffer resolves an empty array.
     */
    @ReactMethod
    fun getRuleLog(promise: Promise) {
        try {
            val array = Arguments.createArray()
            RuleRunner.tailLines(RULE_LOG_LIMIT).forEach { line -> array.pushString(line) }
            promise.resolve(array)
        } catch (error: Throwable) {
            Log.e("WallflowRule", "getRuleLog failed", error)
            promise.resolve(Arguments.createArray())
        }
    }

    /**
     * The last crash breadcrumb written to the `wallflow_crash`
     * SharedPreferences by [WallflowCrashLog] (the default uncaught-exception
     * handler, plus the wallpaper engines when they degrade).
     *
     * Resolves `{ hasCrash, message, at, thread, fatal, stack }`; `hasCrash` is
     * false and the other fields are empty / zero when the process has never
     * recorded one. The self-check screen can therefore explain a previous 闪退
     * even though the process that crashed is gone. Never rejects: an
     * unreadable / absent breadcrumb is simply "no crash recorded".
     */
    @ReactMethod
    fun getLastCrash(promise: Promise) {
        try {
            val crash = WallflowCrashLog.read(context)
            val answer = Arguments.createMap()
            if (crash == null) {
                answer.putBoolean("hasCrash", false)
                answer.putString("message", "")
                answer.putDouble("at", 0.0)
                answer.putString("thread", "")
                answer.putBoolean("fatal", false)
                answer.putString("stack", "")
            } else {
                answer.putBoolean("hasCrash", true)
                answer.putString("message", crash.message)
                answer.putDouble("at", crash.at.toDouble())
                answer.putString("thread", crash.thread)
                answer.putBoolean("fatal", crash.fatal)
                answer.putString("stack", crash.stack)
            }
            promise.resolve(answer)
        } catch (error: Throwable) {
            Log.e(TAG, "getLastCrash failed", error)
            settle {
                promise.resolve(
                    Arguments.createMap().apply {
                        putBoolean("hasCrash", false)
                        putString("message", "")
                        putDouble("at", 0.0)
                        putString("thread", "")
                        putBoolean("fatal", false)
                        putString("stack", "")
                    }
                )
            }
        }
    }

    // ------------------------------------------------------- in-app update

    /**
     * Downloads a release APK into `cacheDir/updates/` and resolves its absolute
     * path, so 立即更新 never needs a browser / downloader round-trip. Progress
     * is pushed as `WallflowUpdateProgress` (`{ percent, downloaded, total }`,
     * throttled to ~4/s). See [UpdateInstaller] for validation and errors.
     */
    @ReactMethod
    fun downloadApk(url: String, fileName: String, promise: Promise) {
        guardedReactMethod("downloadApk", promise) {
            UpdateInstaller.downloadApk(context, url, fileName, promise)
        }
    }

    /**
     * Starts the system installer for a previously downloaded APK. On API 26+
     * without the per-app install grant it opens the "Install unknown apps"
     * page for this package and resolves `{ needsPermission: true }` instead.
     */
    @ReactMethod
    fun installApk(path: String, promise: Promise) {
        guardedReactMethod("installApk", promise) {
            UpdateInstaller.installApk(context, path, promise)
        }
    }

    /**
     * Opens the per-app "Install unknown apps" page, which is what the update
     * sheet's 允许安装 button calls. Resolves whether a settings screen opened.
     */
    @ReactMethod
    fun openInstallPermissionSettings(promise: Promise) {
        guardedReactMethod("openInstallPermissionSettings", promise) {
            UpdateInstaller.openPermissionSettings(context, promise)
        }
    }

    /**
     * Arm a one-shot **test** alarm [seconds] from now for the first persisted
     * **active** rule of any trigger kind, so the whole background pipeline can
     * be proven end to end: the real receiver fires, [RuleRunner] applies the
     * rule and re-arms the next occurrence exactly as it does in the field.
     *
     * Every trigger is eligible — not only a clock rule. An event-driven rule
     * (`screen` / `unlock` / `battery` / `wifi`) has no alarm of its own, so its
     * test is exactly what proves the pipeline without waiting for a broadcast or
     * a service-tick sample. [RuleScheduler.armTestAlarm] arms the one-shot gate
     * bypass and [RuleRunner] consumes it, so the attempt runs even though a
     * clock delivery to an event-driven rule would normally be stale, and even
     * when the rule's interval has not elapsed.
     *
     * Resolves `true` when the alarm was armed and `false` when it could not be
     * (no active rule persisted, AlarmManager refused it) — never rejects, so
     * the test button always gets an answer. The rule that was picked is written
     * to the native rule log (`test=alarm rule=… trigger=… result=…`), which is
     * where the UI reads it from; the resolved value stays a boolean because the
     * JS bridge contract (`scheduleTestAlarm` in `src/native/rules.ts`) is a
     * boolean and was not changed here.
     */
    @ReactMethod
    fun scheduleTestAlarm(seconds: Double, promise: Promise) {
        try {
            val delayMs = testDelayMillis(seconds)
            val ruleId = RuleScheduler.firstActiveRule(context)
            if (ruleId == null) {
                // No enabled rule at all — the one case the UI should report as
                // "没有启用的规则" instead of a pipeline failure.
                Log.w("WallflowRule", "test alarm requested but no active rule is persisted")
                RuleRunner.record("test=alarm result=skipped detail=no-active-rule")
                promise.resolve(false)
                return
            }
            promise.resolve(RuleScheduler.armTestAlarm(context, ruleId, delayMs))
        } catch (error: Throwable) {
            Log.e("WallflowRule", "scheduleTestAlarm failed", error)
            promise.resolve(false)
        }
    }

    /**
     * Whether [WallflowService] — the foreground service that owns the 15 s rule
     * tick and keeps the schedule alive after the task is swiped away — is
     * running right now.
     *
     * Reads the service list of this app (`ActivityManager.getRunningServices`
     * only ever returns the caller's own services on modern Android) instead of a
     * cached start flag, so a service the OS killed counts as not running. The
     * process-local flag is only a fallback for the rare device where the running
     * service list cannot be read.
     *
     * Never rejects; an unreadable answer resolves `false`.
     */
    @ReactMethod
    fun isServiceRunning(promise: Promise) {
        try {
            promise.resolve(serviceRunning() || WallflowService.isRunning())
        } catch (error: Throwable) {
            Log.e("WallflowRule", "isServiceRunning failed", error)
            promise.resolve(false)
        }
    }

    /**
     * Start [WallflowService] if at least one rule is persisted.
     *
     * The scheduler already does this on every `syncRules`, but the JS side
     * (`startBackgroundService` in `src/native/rules.ts`) exposes an explicit
     * call for the foreground moment where API 31+ always allows a foreground
     * service start. Resolves `true` when a start was requested, `false` when
     * there is no rule to keep alive.
     */
    @ReactMethod
    fun startService(promise: Promise) {
        try {
            promise.resolve(WallflowService.ensureRunning(context))
        } catch (error: Throwable) {
            Log.e("WallflowRule", "startService failed", error)
            promise.resolve(false)
        }
    }

    /**
     * Stop [WallflowService].
     *
     * Stops the tick loop immediately; rules already persisted keep their alarms,
     * so a later start (or the next rule alarm) resumes the schedule. Resolves
     * `true` — stopping is idempotent and a service that was not running is still
     * the requested state.
     */
    @ReactMethod
    fun stopService(promise: Promise) {
        try {
            WallflowService.stop(context)
            promise.resolve(true)
        } catch (error: Throwable) {
            Log.e("WallflowRule", "stopService failed", error)
            promise.resolve(false)
        }
    }

    /**
     * A test delay in millis: a non-finite or non-positive [seconds] means "now",
     * and anything above an hour is clamped, so a bad argument cannot park an
     * alarm in place of the rule's real schedule for long.
     */
    private fun testDelayMillis(seconds: Double): Long {
        if (!seconds.isFinite()) return MIN_TEST_DELAY_MS
        return (seconds * 1_000.0).toLong().coerceIn(MIN_TEST_DELAY_MS, MAX_TEST_DELAY_MS)
    }

    /** Whether this app's [WallflowService] is in the running-service list. */
    @Suppress("DEPRECATION")
    private fun serviceRunning(): Boolean {
        val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
            ?: return false
        return try {
            manager.getRunningServices(Int.MAX_VALUE)
                .orEmpty()
                .any { info -> info.service?.className == WallflowService::class.java.name }
        } catch (error: Exception) {
            Log.e("WallflowRule", "could not read the running services", error)
            false
        }
    }

    /** Whether the OS lets this app use exact alarms right now. */
    @ReactMethod
    fun hasExactAlarmPermission(promise: Promise) {
        try {
            val manager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
            val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                manager?.canScheduleExactAlarms() == true
            } else {
                true
            }
            promise.resolve(granted)
        } catch (error: Throwable) {
            Log.e("WallflowRule", "hasExactAlarmPermission failed", error)
            promise.resolve(false)
        }
    }

    /**
     * Whether exact alarms are granted, spelled the way the platform names it.
     * Same answer as [hasExactAlarmPermission]; kept so the JS settings screen can
     * ask with the API's own name. Before API 31 exact alarms are always allowed.
     */
    @ReactMethod
    fun canScheduleExactAlarms(promise: Promise) {
        try {
            val manager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
            val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                manager?.canScheduleExactAlarms() == true
            } else {
                true
            }
            promise.resolve(granted)
        } catch (error: Throwable) {
            Log.e(TAG, "canScheduleExactAlarms failed", error)
            promise.resolve(false)
        }
    }

    /**
     * Opens the system screen that grants "Alarms & reminders" to this app
     * (API 31+). Resolves `true` when a settings activity was started, `false`
     * when the OS has nothing to grant (pre-31 exact alarms are install-time).
     *
     * A rule that is armed with `setAndAllowWhileIdle` instead still works, just
     * imprecisely, so a rejected promise is only a hint for the UI.
     */
    @ReactMethod
    fun openExactAlarmSettings(promise: Promise) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            // Nothing to grant: exact alarms were never user-controlled here.
            promise.resolve(false)
            return
        }

        val packageUri = Uri.parse("package:${context.packageName}")
        try {
            context.startActivity(
                Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM)
                    .setData(packageUri)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
            promise.resolve(true)
        } catch (error: ActivityNotFoundException) {
            // Some OEM builds do not export that screen; the app's own details
            // page is where the permission toggle then lives.
            Log.w(TAG, "no exact-alarm settings activity; opening the app details", error)
            try {
                context.startActivity(
                    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                        .setData(packageUri)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                )
                promise.resolve(true)
            } catch (fallback: Throwable) {
                Log.e(TAG, "could not open the app settings", fallback)
                promise.reject(
                    "E_EXACT_ALARM_SETTINGS",
                    "无法打开精确闹钟设置：${describe(fallback)}",
                    fallback
                )
            }
        } catch (error: Throwable) {
            Log.e(TAG, "could not open the exact-alarm settings", error)
            promise.reject("E_EXACT_ALARM_SETTINGS", "无法打开精确闹钟设置：${describe(error)}", error)
        }
    }

    /**
     * Selects [WallflowLiveWallpaperService], preferring to do it without
     * leaving the app.
     *
     * **Direct bind first.** [bindLiveWallpaperDirectly] asks
     * `WallpaperManager.setWallpaperComponent` (reflectively, through
     * [LiveWallpaperBinder]) to bind the service. When the OS accepts the call
     * the clip is already stored, so this resolves
     * `{ ok: true, needsPick: false, selected: true }` and *no* system panel is
     * opened — the preview's 动态壁纸 row simply reports 已设为动态壁纸. A
     * `SecurityException` / `NoSuchMethodException` / `InvocationTargetException`
     * / `IllegalArgumentException` (the OEM / platform cases, and the normal
     * case on stock Android where `SET_WALLPAPER_COMPONENT` is signature-only)
     * falls through to the system preview below and answers
     * `needsPick: true` so JS can show the system-panel hint. JS can ask
     * [canBindLiveDirectly] before starting the flow to know whether the direct
     * bind is even reachable on this device.
     *
     * **System preview fallback.** This is the public way to give the user a
     * *moving* wallpaper on releases that refuse the direct bind: the intent
     * names the wallpaper service, the system previews it and, on confirm, binds
     * it — after which the service's surface is what the home screen shows.
     * `WallpaperManager.setBitmap` (what [setWallpaper] does) writes a still
     * image, so it can never replace this path.
     *
     * The intent is always `ACTION_CHANGE_LIVE_WALLPAPER` carrying
     * `EXTRA_LIVE_WALLPAPER_COMPONENT` for our service, started from the current
     * Activity with `FLAG_ACTIVITY_NEW_TASK` (OEM launchers refuse the preview
     * from an application context, and the preview is its own system task). It
     * falls back to `ACTION_LIVE_WALLPAPER_CHOOSER` only when no activity can
     * resolve the preview (older / heavily customized launchers).
     *
     * **The deterministic return path.** Confirming in that picker is
     * asynchronous and usually does *not* produce a result code, so the module
     * both:
     *
     *  - handles `onActivityResult` when a device does deliver one
     *    ([handleLivePickerResult]), and
     *  - observes the app resume ([onAppResumed]) for the common case where the
     *    picker simply closes back into this task.
     *
     * Either way [finishLivePick] runs exactly once: it re-reads
     * [WallpaperManager.getWallpaperInfo] and emits
     * [EVENT_LIVE_WALLPAPER_SELECTED] with `{ selected, needsPick, component,
     * at }`, which is the callback JS turns into 已启用. The returned map is the
     * answer *at call time* — JS does not have to branch on it, and it is
     * deliberately not held open, so a picker the user never returns from can
     * never freeze the apply button.
     *
     * The pick request is stamped before the intent: [setLiveWallpaper] answers
     * `needsPick = true` (status `needs_user_pick`) when the direct bind was
     * refused, and JS answers exactly by calling this method, so the pair of
     * stamps is what lets the next [setLiveWallpaper] /
     * [isLiveWallpaperSelected] report the selection even where the OS will not.
     */
    @ReactMethod
    fun openLiveWallpaperPicker(promise: Promise) {
        guardedReactMethod("openLiveWallpaperPicker", promise) {
            openLiveWallpaperPickerInternal(promise)
        }
    }

    private fun openLiveWallpaperPickerInternal(promise: Promise) {
        val component = liveComponent()
        // A caller that stored the clip with setLiveWallpaperVideo (or whose
        // setLiveWallpaper ran on a build without the direct bind) still gets the
        // no-panel path when this release allows it.
        if (bindLiveWallpaperDirectly()) {
            promise.resolve(directLiveWallpaperAnswer())
            return
        }
        val requestedAt = System.currentTimeMillis()
        livePickOpenedAt = requestedAt
        // Remember that the user is being sent to pick: the service stamps when
        // the system binds it, and [liveWallpaperState] uses the two to tell a
        // confirmed selection from a cancelled one on the releases where the OS
        // will not report the current wallpaper to this app.
        try {
            WallflowLiveWallpaperService.prefs(context).edit()
                .putLong(WallflowLiveWallpaperService.KEY_PICK_REQUESTED_AT, requestedAt)
                .apply()
        } catch (error: Exception) {
            Log.w("WallflowLive", "could not record the live-wallpaper pick request", error)
        }

        // Prefer the foreground Activity: a few OEM launchers refuse to resolve
        // the preview from an application context.
        val activity = reactApplicationContext.currentActivity
        val starter: Context = activity ?: context
        val preview = Intent(WallpaperManager.ACTION_CHANGE_LIVE_WALLPAPER)
            .putExtra(WallpaperManager.EXTRA_LIVE_WALLPAPER_COMPONENT, component)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            if (activity != null) {
                activity.startActivity(preview)
            } else {
                starter.startActivity(preview)
            }
            promise.resolve(livePickerAnswer())
            return
        } catch (error: ActivityNotFoundException) {
            Log.w("WallflowLive", "no live-wallpaper preview activity; opening the chooser", error)
        } catch (error: Exception) {
            Log.w("WallflowLive", "could not open the live-wallpaper preview", error)
            livePickOpenedAt = 0L
            promise.reject(
                "E_LIVE_WALLPAPER_PICKER",
                "无法打开动态壁纸设置：${describe(error)}",
                error
            )
            return
        }

        try {
            val chooser = Intent(WallpaperManager.ACTION_LIVE_WALLPAPER_CHOOSER)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (activity != null) {
                activity.startActivity(chooser)
            } else {
                starter.startActivity(chooser)
            }
            promise.resolve(livePickerAnswer())
        } catch (error: Exception) {
            Log.w("WallflowLive", "could not open the live-wallpaper chooser", error)
            livePickOpenedAt = 0L
            promise.reject(
                "E_LIVE_WALLPAPER_PICKER",
                "无法打开动态壁纸选择器：${describe(error)}",
                error
            )
        }
    }

    /**
     * Whether the system's current live wallpaper is
     * [WallflowLiveWallpaperService], by comparing
     * [WallpaperManager.getWallpaperInfo]'s component with ours.
     *
     * Resolves a boolean and never rejects: an unreadable OS answer resolves
     * `false` (which is also the honest answer when a still image is set).
     * API 34+ only lets an app read the current wallpaper when it declares
     * `QUERY_WALLPAPER`; this build does, and [isLiveWallpaperSelectedNow]
     * additionally falls back to the engine-bound stamp for OEM builds that
     * still answer `null`.
     */
    @ReactMethod
    fun isLiveWallpaperSelected(promise: Promise) {
        try {
            val selected = isLiveWallpaperSelectedNow()
            Log.i(TAG, "isLiveWallpaperSelected -> $selected (${componentText(liveComponent())})")
            promise.resolve(selected)
        } catch (error: Throwable) {
            Log.e(TAG, "isLiveWallpaperSelected failed", error)
            promise.resolve(false)
        }
    }

    /** The live wallpaper component this app owns. */
    private fun liveComponent(): ComponentName =
        ComponentName(context, WallflowLiveWallpaperService::class.java)

    /**
     * Asks the OS to bind [WallflowLiveWallpaperService] **itself**, without
     * sending the user through the system preview.
     *
     * The hidden `WallpaperManager.setWallpaperComponent(ComponentName)` is
     * looked up reflectively by [LiveWallpaperBinder] (it is not in the public
     * SDK), and the clip / still are already committed to
     * [WallflowLiveWallpaperService.PREFS_NAME] before this is called, so a
     * normal return means the launcher paints the moving wallpaper immediately
     * and no system panel has to appear.
     *
     * On most devices the direct bind is **impossible**: the device has no
     * reachable hidden method or the platform enforces the signature-only
     * `SET_WALLPAPER_COMPONENT` permission, throwing `NoSuchMethodException` /
     * `SecurityException` / `InvocationTargetException`. Those are the
     * *expected* fallback triggers and answer `false`, which sends the caller to
     * [openLiveWallpaperPicker] (the picker intent) or makes
     * [setLiveWallpaper] report `needsPick = true`. Any other failure is logged
     * under `WallflowLive` and treated the same way instead of escaping the
     * bridge.
     */
    private fun bindLiveWallpaperDirectly(): Boolean =
        LiveWallpaperBinder.bind(context, liveComponent())

    /**
     * Whether the hidden direct-bind method can be reached through reflection on
     * this device, so JS can decide the UX up front
     * (`NativeModules.WallpaperModule.canBindLiveDirectly()`).
     *
     * Resolves a boolean and never rejects: `true` when the reflective lookup
     * of `WallpaperManager.setWallpaperComponent(ComponentName)` succeeds,
     * `false` when the method is absent / hidden from this app (or on any
     * failure, which is logged under `WallflowLive`). Note that `true` is a hint,
     * not a guarantee: invoking the method can still throw `SecurityException`
     * because `SET_WALLPAPER_COMPONENT` is signature|privileged. That is why the
     * apply path still returns `needsPick = true` when the bind is refused and
     * falls back to [openLiveWallpaperPicker], and why `false` means the direct
     * bind is impossible here.
     */
    @ReactMethod
    fun canBindLiveDirectly(promise: Promise) {
        try {
            val available = LiveWallpaperBinder.canBindDirectly(context)
            Log.i("WallflowLive", "canBindLiveDirectly -> $available")
            settle { promise.resolve(available) }
        } catch (error: Throwable) {
            // A capability probe must never crash the bridge.
            Log.w("WallflowLive", "canBindLiveDirectly failed", error)
            settle { promise.resolve(false) }
        }
    }

    /**
     * The answer of a successful [bindLiveWallpaperDirectly]: the whole point is
     * `needsPick = false` — JS shows 已设为动态壁纸 and must not open the system
     * panel.
     */
    private fun directLiveWallpaperAnswer(): WritableMap {
        return Arguments.createMap().apply {
            putBoolean("ok", true)
            putBoolean("needsPick", false)
            putBoolean("selected", true)
            putString("status", "selected")
            putBoolean("pickerOpened", false)
            putString("method", "set-wallpaper-component")
            putString("component", componentText(liveComponent()))
        }
    }

    /**
     * The authoritative "is our live wallpaper binding?" check.
     *
     * `getWallpaperInfo()` is the source of truth whenever the OS answers: a
     * live wallpaper that is not ours is a definitive `false`, and a **null**
     * answer on a read that succeeded is the definitive "no live wallpaper"
     * (the user is on a still image). Only when the call itself fails — an OEM
     * that will not answer at all — does the engine's bind stamp stand in: a
     * bind recorded at or after the last pick request is then the evidence the
     * user confirmed.
     *
     * That distinction is what keeps the flow deterministic around the picker:
     * the system may instantiate this service for its preview *before* the user
     * confirms, which stamps a bind, so a null-but-readable answer has to mean
     * "not selected" instead of falling back to that stamp.
     */
    private fun isLiveWallpaperSelectedNow(): Boolean = liveSelection().first

    /**
     * `selected` plus the evidence behind it, shared by
     * [isLiveWallpaperSelectedNow] and [liveWallpaperState].
     *
     * The second value is `"wallpaper-info"` when
     * [WallpaperManager.getWallpaperInfo] answered (even with null) and
     * `"engine-bound"` only when it could not be read.
     */
    private fun liveSelection(): Pair<Boolean, String> {
        val component = liveComponent()
        val current = readCurrentWallpaper()
        val info = current.info

        if (current.readable) {
            if (info == null) return false to "wallpaper-info"
            val other = info.component
            val ours = other != null &&
                other.packageName == component.packageName &&
                other.className == component.className
            return ours to "wallpaper-info"
        }

        val preferences = WallflowLiveWallpaperService.prefs(context)
        val boundAt = preferences.getLong(WallflowLiveWallpaperService.KEY_ENGINE_BOUND_AT, 0L)
        val askedAt = preferences.getLong(WallflowLiveWallpaperService.KEY_PICK_REQUESTED_AT, 0L)
        return (boundAt > 0L && boundAt >= askedAt) to "engine-bound"
    }

    /**
     * One read of [WallpaperManager.getWallpaperInfo], with "the OS refused"
     * kept apart from "there is no live wallpaper": both are `null` info, but
     * only the first may fall back to the engine-bound stamp.
     */
    private fun readCurrentWallpaper(): CurrentWallpaper {
        return try {
            CurrentWallpaper(WallpaperManager.getInstance(context).wallpaperInfo, true)
        } catch (error: SecurityException) {
            Log.w(TAG, "the OS would not report the current wallpaper", error)
            CurrentWallpaper(null, false)
        } catch (error: Exception) {
            Log.w(TAG, "could not read the current wallpaper", error)
            CurrentWallpaper(null, false)
        }
    }

    /** [WallpaperManager.getWallpaperInfo]'s answer, plus whether it was readable at all. */
    private data class CurrentWallpaper(val info: WallpaperInfo?, val readable: Boolean)

    /**
     * The answer [openLiveWallpaperPicker] resolves once the system panel was
     * actually opened.
     *
     * `needsPick` is always `true`: the user is standing in front of the panel
     * and still has to confirm, so JS must show the system-panel hint instead of
     * claiming success. A stale `selected` value is only informational here —
     * [finishLivePick] re-reads the wallpaper and emits the definitive event.
     */
    private fun livePickerAnswer(): WritableMap {
        return Arguments.createMap().apply {
            putBoolean("ok", true)
            putBoolean("selected", isLiveWallpaperSelectedNow())
            putBoolean("needsPick", true)
            putString("status", NEEDS_USER_PICK)
            putBoolean("pickerOpened", true)
            putString("method", "picker")
            putString("component", componentText(liveComponent()))
        }
    }

    /**
     * The `onActivityResult` half of the picker return. Most devices deliver
     * none — and a `RESULT_CANCELED` that arrives within the same instant as the
     * start is the known `FLAG_ACTIVITY_NEW_TASK` artefact, not a real cancel —
     * so a result only settles the pick when it is `RESULT_OK` or the pick has
     * been open long enough to be real. Everything else waits for
     * [onAppResumed].
     */
    private fun handleLivePickerResult(resultCode: Int) {
        if (livePickOpenedAt <= 0L) return
        val elapsed = System.currentTimeMillis() - livePickOpenedAt
        if (resultCode != Activity.RESULT_OK && elapsed < LIVE_PICK_MIN_ELAPSED_MS) return
        finishLivePick("activity-result")
    }

    /**
     * The `onResume` half of the picker return: the picker is its own task, so
     * the app coming back to the foreground is the signal that the user is done.
     * A resume that arrives almost immediately is not trusted (some launchers
     * hand control back before the preview is drawn); the check is re-run when
     * the minimum elapsed window has passed.
     */
    private fun onAppResumed() {
        if (livePickOpenedAt <= 0L) return
        val elapsed = System.currentTimeMillis() - livePickOpenedAt
        if (elapsed >= LIVE_PICK_MIN_ELAPSED_MS) {
            finishLivePick("resume")
            return
        }

        livePickCheck?.let { mainHandler.removeCallbacks(it) }
        val delayed = Runnable { finishLivePick("resume") }
        livePickCheck = delayed
        mainHandler.postDelayed(delayed, LIVE_PICK_MIN_ELAPSED_MS - elapsed)
    }

    /**
     * Settles the outstanding pick exactly once: re-checks the selection, logs
     * the outcome and pushes [EVENT_LIVE_WALLPAPER_SELECTED] to JS so the screen
     * can show 已启用 (or stay silent when the user cancelled).
     *
     * Safe from any of the callback paths: the stamp is cleared before the event
     * is emitted, so a result followed by a resume cannot report twice.
     */
    private fun finishLivePick(source: String) {
        if (livePickOpenedAt <= 0L) return
        livePickOpenedAt = 0L
        livePickCheck?.let { mainHandler.removeCallbacks(it) }
        livePickCheck = null

        val selected = isLiveWallpaperSelectedNow()
        Log.i(TAG, "live wallpaper picker returned ($source): selected=$selected")
        emitLiveWallpaperSelected(selected)
    }

    /** Push the picker outcome to JS, best effort (no bridge is a no-op). */
    private fun emitLiveWallpaperSelected(selected: Boolean) {
        val payload = Arguments.createMap().apply {
            putBoolean("selected", selected)
            putBoolean("needsPick", !selected)
            putString("status", if (selected) "selected" else NEEDS_USER_PICK)
            putString("component", componentText(liveComponent()))
            putDouble("at", System.currentTimeMillis().toDouble())
        }
        try {
            if (!context.hasActiveReactInstance()) return
            context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                ?.emit(EVENT_LIVE_WALLPAPER_SELECTED, payload)
        } catch (error: Throwable) {
            // A reload can tear the emitter down between the check and the emit.
            Log.w(TAG, "could not emit $EVENT_LIVE_WALLPAPER_SELECTED", error)
        }
    }

    // -------------------------------------------------------- 光栅 (parallax)

    /**
     * Stores the images of the vivo-style 光栅 lock-screen wallpaper.
     *
     * [urisCsv] is 1..6 image sources separated by `,` / `;` / newlines, in
     * **front-to-back order**: the first image is the layer the lock screen shows
     * while the phone is still, and every later image becomes one step deeper in
     * the stack. A comma inside a source must be percent-encoded, because this
     * argument is a CSV.
     *
     * Every source is validated by decoding it and is then re-encoded into
     * `files/parallax/layer-<n>.jpg`. Copying is deliberate: a live wallpaper
     * outlives this app, a `content://` grant can be revoked and a dev build's
     * Metro url dies with the dev server, while the private JPEG survives a
     * reboot. [ParallaxWallpaperService] only ever reads those files.
     *
     * Resolves `{ ok, selected, needsPick, count, status, scope,
     * appliesToBothSurfaces, component }`:
     *
     *  - the stack is stored in `files/parallax/` first, so a refused bind still
     *    leaves the chosen photos ready for the next attempt;
     *  - the engine is then bound, if possible, **directly** — the hidden
     *    `WallpaperManager.setWallpaperComponent` through
     *    [ParallaxWallpaperService.selectDirectly] / [LiveWallpaperBinder].
     *    When the OS refuses (`SecurityException` / `NoSuchMethodException` /
     *    `InvocationTargetException` — the normal case on stock Android, where
     *    `SET_WALLPAPER_COMPONENT` is signature-only), the previous wallpaper is
     *    kept and `needsPick` is `true`; JS then calls [openParallaxPicker], which
     *    opens the system live-wallpaper picker (`ACTION_CHANGE_LIVE_WALLPAPER`)
     *    as the fallback. A background [RuleRunner] apply cannot open a picker,
     *    so it simply keeps the current wallpaper;
     *  - `ok` is `true` whenever the stack was stored (the resolve only happens
     *    after the commit); `selected` is the direct-bind / current-wallpaper
     *    verdict, and `needsPick` is its inverse — `true` means the user still
     *    has to confirm WallFlow in the system picker;
     *  - `count` — how many layers were stored (1..6);
     *  - `scope` is always `"lock"` and `appliesToBothSurfaces` is always `true`.
     *    Android paints a selected live wallpaper on both surfaces; the UI copy
     *    has to say so even though WallFlow offers this engine as its 光栅
     *    lock-screen feature.
     *
     * Rejects with `E_PARALLAX_COUNT` (not 1..6 images), `E_PARALLAX_SOURCE`
     * (an image cannot be read / decoded), `E_PARALLAX_MEMORY` (an image is too
     * large to decode), `E_PARALLAX_PERMISSION` (its grant is gone),
     * `E_PARALLAX_STORE` (the layers cannot be written) and `E_PARALLAX`
     * (anything else). The work runs on a worker thread and is settled through
     * [settle], so a reload mid-store never throws out of it.
     */
    @ReactMethod
    fun setParallaxWallpaper(urisCsv: String, promise: Promise) {
        guardedReactMethod("setParallaxWallpaper", promise) {
            setParallaxWallpaperInternal(urisCsv, promise)
        }
    }

    private fun setParallaxWallpaperInternal(urisCsv: String, promise: Promise) {
        val sources = parseParallaxSources(urisCsv)
        val maxLayers = ParallaxWallpaperService.MAX_LAYERS
        if (sources.isEmpty()) {
            promise.reject("E_PARALLAX_COUNT", "光栅壁纸需要 1–$maxLayers 张图片")
            return
        }
        if (sources.size > maxLayers) {
            promise.reject(
                "E_PARALLAX_COUNT",
                "光栅壁纸最多 $maxLayers 张图片（收到 ${sources.size} 张）"
            )
            return
        }

        Thread {
            try {
                val files = storeParallaxLayers(sources)
                // Apply right here by binding the engine directly. No system
                // wallpaper picker and no navigation: an OS that refuses the bind
                // keeps the currently set wallpaper, and the answer reports it.
                val selected = parallaxSelected() ||
                    ParallaxWallpaperService.selectDirectly(context)
                Log.i(
                    "WallflowLive",
                    "parallax wallpaper stored: ${files.size} layer(s) " +
                        "applied=$selected needsPick=${!selected} " +
                        "direct=attempted picker=needsPick"
                )
                settle { promise.resolve(parallaxAnswer(files.size, selected)) }
            } catch (error: ParallaxSourceException) {
                Log.e(TAG, "could not store the parallax layers", error)
                settle {
                    promise.reject(
                        "E_PARALLAX_SOURCE",
                        error.message ?: "无法读取光栅壁纸图片",
                        error
                    )
                }
            } catch (error: OutOfMemoryError) {
                Log.e(TAG, "the parallax images are too large", error)
                settle { promise.reject("E_PARALLAX_MEMORY", "图片过大，无法设置为光栅壁纸") }
            } catch (error: SecurityException) {
                Log.e(TAG, "no permission to read the parallax images", error)
                settle {
                    promise.reject(
                        "E_PARALLAX_PERMISSION",
                        "没有读取图片的权限：${describe(error)}",
                        error
                    )
                }
            } catch (error: IOException) {
                Log.e(TAG, "could not store the parallax layers", error)
                settle {
                    promise.reject(
                        "E_PARALLAX_STORE",
                        "无法保存光栅壁纸：${describe(error)}",
                        error
                    )
                }
            } catch (error: Exception) {
                Log.e(TAG, "setParallaxWallpaper failed", error)
                settle {
                    promise.reject("E_PARALLAX", "无法设置光栅壁纸：${describe(error)}", error)
                }
            } catch (error: Throwable) {
                // Never let an Error kill the worker thread / the process.
                Log.e(TAG, "setParallaxWallpaper failed", error)
                WallflowCrashLog.record(context, error, "WallpaperModule.setParallaxWallpaper")
                settle {
                    promise.reject("E_PARALLAX", "无法设置光栅壁纸：${describe(error)}", error)
                }
            }
        }.start()
    }

    /**
     * Opens the system's live-wallpaper preview for
     * [ParallaxWallpaperService] — the fallback when the direct bind is not
     * possible on this device.
     *
     * [setParallaxWallpaper] tries the direct bind first and resolves
     * `needsPick = true` when the OS refuses it; JS answers that by calling this
     * method. [RuleRunner.applyParallax] runs in the background and cannot open
     * an Activity, so it keeps the current wallpaper instead. This method is
     * therefore the user-confirmed fallback route, not the primary one.
     *
     * The intent is `ACTION_CHANGE_LIVE_WALLPAPER` with
     * `EXTRA_LIVE_WALLPAPER_COMPONENT` for this service, started from the
     * foreground Activity when there is one (a few OEM launchers refuse to
     * resolve the preview from an application context) and falling back to
     * `ACTION_LIVE_WALLPAPER_CHOOSER` only when no activity resolves the
     * preview.
     *
     * Resolves `{ ok, selected, needsPick, status, scope, appliesToBothSurfaces,
     * component }`, the answer *at call time*; it is deliberately not held open,
     * so a picker the user never returns from cannot freeze the apply button.
     * JS can call [setParallaxWallpaper] again (or the same selection check) to
     * refresh `needsPick`.
     */
    @ReactMethod
    fun openParallaxPicker(promise: Promise) {
        guardedReactMethod("openParallaxPicker", promise) {
            openParallaxPickerInternal(promise)
        }
    }

    private fun openParallaxPickerInternal(promise: Promise) {
        val component = parallaxComponent()
        val preview = Intent(WallpaperManager.ACTION_CHANGE_LIVE_WALLPAPER)
            .putExtra(WallpaperManager.EXTRA_LIVE_WALLPAPER_COMPONENT, component)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

        // Prefer the foreground Activity: a few OEM launchers refuse to resolve
        // the preview from an application context.
        val activity = context.currentActivity
        try {
            if (activity != null) {
                activity.startActivity(preview)
            } else {
                context.startActivity(preview)
            }
            Log.i(TAG, "opened the parallax preview for ${componentText(component)}")
            promise.resolve(parallaxPickerAnswer())
            return
        } catch (error: ActivityNotFoundException) {
            Log.w("WallflowLive", "no live-wallpaper preview activity; opening the chooser", error)
        } catch (error: Throwable) {
            Log.w("WallflowLive", "could not open the parallax preview", error)
            promise.reject(
                "E_PARALLAX_PICKER",
                "无法打开光栅壁纸设置：${describe(error)}",
                error
            )
            return
        }

        try {
            val chooser = Intent(WallpaperManager.ACTION_LIVE_WALLPAPER_CHOOSER)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (activity != null) {
                activity.startActivity(chooser)
            } else {
                context.startActivity(chooser)
            }
            promise.resolve(parallaxPickerAnswer())
        } catch (error: Throwable) {
            Log.w("WallflowLive", "could not open the live-wallpaper chooser", error)
            promise.reject(
                "E_PARALLAX_PICKER",
                "无法打开动态壁纸选择器：${describe(error)}",
                error
            )
        }
    }

    /**
     * Remembers the ids of the photos the 光栅 picker has chosen, in
     * front-to-back order.
     *
     * [idsJson] is a JSON array of the app's wallpaper ids (a CSV is accepted
     * too). The screen keeps the same ordered list in AsyncStorage under
     * `wallflow:parallax` for its own restore; this native copy lives in
     * [ParallaxWallpaperService.PREFS_NAME] beside the copied layer files and
     * their sources, so a cold-booted wallpaper process can see the selected
     * stack without the app. Applying the stack still goes through
     * [setParallaxWallpaper], which commits the actual JPEG layer list the
     * engine paints.
     *
     * `commit()` is deliberate: the selection must survive a process kill
     * immediately after the promise resolves. Resolves with the number of ids
     * stored (0 clears the selection); rejects only when the preference write
     * fails.
     */
    /**
     * Persists the preview framing for one wallpaper so the gyroscope wallpaper
     * layers keep the same composition. Values are dp offsets and a scale about
     * the centre, exactly what the preview stores in AsyncStorage.
     */
    @ReactMethod
    fun saveWallpaperFraming(id: String, scale: Double, x: Double, y: Double, promise: Promise) {
        guardedReactMethod("saveWallpaperFraming", promise) {
            try {
                ParallaxWallpaperService.saveFraming(
                    context,
                    id.trim(),
                    scale.toFloat(),
                    x.toFloat(),
                    y.toFloat()
                )
                promise.resolve(true)
            } catch (error: Throwable) {
                Log.w(TAG, "could not save the framing", error)
                promise.resolve(false)
            }
        }
    }

    @ReactMethod
    fun saveParallaxSelection(idsJson: String, promise: Promise) {
        guardedReactMethod("saveParallaxSelection", promise) {
            val ids = parseParallaxIds(idsJson)
            val committed = ParallaxWallpaperService.prefs(context).edit()
                .putString(
                    ParallaxWallpaperService.KEY_SELECTION,
                    ParallaxWallpaperService.encodeArray(ids)
                )
                .commit()
            if (!committed) {
                promise.reject("E_PARALLAX_SELECTION", "无法保存光栅壁纸选择")
                return@guardedReactMethod
            }
            promise.resolve(ids.size)
        }
    }

    /**
     * Parses the ordered id list of [saveParallaxSelection]: a JSON array (the
     * shape the screen writes) or, for older callers, a comma / semicolon /
     * newline separated list. Blank entries and duplicates are dropped and the
     * count is capped at [ParallaxWallpaperService.MAX_LAYERS].
     */
    private fun parseParallaxIds(raw: String): List<String> {
        val trimmed = raw.trim()
        val parsed: List<String> = if (trimmed.startsWith("[")) {
            try {
                val array = JSONArray(trimmed)
                buildList(array.length()) {
                    for (index in 0 until array.length()) {
                        val value = array.optString(index, "").trim()
                        if (value.isNotEmpty()) add(value)
                    }
                }
            } catch (error: Exception) {
                Log.w(TAG, "could not parse the parallax selection", error)
                emptyList()
            }
        } else {
            trimmed.split(',', ';', '\n', '\r')
                .map { value -> value.trim() }
                .filter { value -> value.isNotEmpty() }
        }
        return parsed.distinct().take(ParallaxWallpaperService.MAX_LAYERS)
    }

    /**
     * Splits the 1..6 source list of [setParallaxWallpaper]: comma, semicolon
     * and newline separated, blank entries ignored and duplicates dropped, so a
     * sloppy caller cannot store the same photo twice.
     */
    private fun parseParallaxSources(urisCsv: String): List<String> =
        urisCsv.split(',', ';', '\n', '\r')
            .map { source -> source.trim() }
            .filter { source -> source.isNotEmpty() }
            .distinct()

    /**
     * Decodes every source, downsizes it to [PARALLAX_MAX_DIMENSION] and writes
     * it as `files/parallax/layer-<n>.jpg`, returning the files in
     * front-to-back order.
     *
     * An unchanged stack (same sources, files still present) is reused instead
     * of re-encoded, which is what keeps re-applying the same 光栅 cheap. A
     * failure while writing aborts the request without touching the stored
     * preference list, and layers beyond the new count are deleted so shortening
     * the stack cannot leave a stale image in the wallpaper.
     */
    private fun storeParallaxLayers(sources: List<String>): List<File> {
        val directory = File(context.filesDir, PARALLAX_DIRECTORY)
        if (!directory.isDirectory && !directory.mkdirs()) {
            throw IOException("无法创建光栅壁纸目录：${directory.absolutePath}")
        }

        val storedSources = ParallaxWallpaperService.storedSources(context)
        val storedLayers = ParallaxWallpaperService.layerPaths(context)
        if (storedSources == sources &&
            storedLayers.size == sources.size &&
            storedLayers.all { path -> File(path).isFile }
        ) {
            Log.i(TAG, "parallax layers unchanged; reusing ${storedLayers.size} file(s)")
            return storedLayers.map(::File)
        }

        val written = ArrayList<File>(sources.size)
        sources.forEachIndexed { index, source ->
            val target = File(directory, "$PARALLAX_LAYER_PREFIX$index.jpg")
            val temporary = File(directory, "$PARALLAX_LAYER_PREFIX$index.jpg.tmp")

            val bitmap = try {
                decodeParallaxSource(source)
            } catch (error: OutOfMemoryError) {
                throw ParallaxSourceException("图片过大，无法读取第 ${index + 1} 张图片", error)
            } catch (error: Exception) {
                throw ParallaxSourceException(
                    "无法读取第 ${index + 1} 张图片：${describe(error)}",
                    error
                )
            }

            try {
                val scaled = scaleDown(bitmap, PARALLAX_MAX_DIMENSION)
                try {
                    FileOutputStream(temporary).use { output ->
                        if (!scaled.compress(Bitmap.CompressFormat.JPEG, PARALLAX_QUALITY, output)) {
                            throw IOException("无法编码第 ${index + 1} 张图片")
                        }
                    }
                    if (!temporary.renameTo(target)) {
                        // renameTo fails on some file systems; a copy still leaves
                        // the engine with a complete layer either way.
                        temporary.copyTo(target, overwrite = true)
                        temporary.delete()
                    }
                } finally {
                    if (scaled !== bitmap && !scaled.isRecycled) scaled.recycle()
                }
            } catch (error: Exception) {
                temporary.delete()
                throw ParallaxSourceException(
                    "无法保存第 ${index + 1} 张图片：${describe(error)}",
                    error
                )
            } finally {
                if (!bitmap.isRecycled) bitmap.recycle()
            }
            written.add(target)
        }

        for (index in sources.size until ParallaxWallpaperService.MAX_LAYERS) {
            File(directory, "$PARALLAX_LAYER_PREFIX$index.jpg").delete()
        }

        // commit(), not apply(): the wallpaper process must find the stack even
        // if this process is killed the moment the promise resolves.
        val editor = ParallaxWallpaperService.prefs(context).edit()
            .putString(
                ParallaxWallpaperService.KEY_LAYERS,
                ParallaxWallpaperService.encodeArray(written.map { file -> file.absolutePath })
            )
            .putString(
                ParallaxWallpaperService.KEY_SOURCES,
                ParallaxWallpaperService.encodeArray(sources)
            )
        if (!editor.commit()) {
            throw IOException("无法保存光栅壁纸设置")
        }
        Log.i(TAG, "parallax layers written: ${written.map { file -> file.absolutePath }}")
        return written
    }

    /**
     * Decodes one source of the 光栅 stack.
     *
     * Every local shape goes through [ParallaxSources] (the service's own
     * decoder), so a source that validates here is exactly a source the engine
     * can paint. A `http(s)` source is downloaded once into a cache file and
     * then decoded from there: Metro serves `require()`d images from its dev
     * server, but a live wallpaper must never depend on the network at redraw
     * time, so the bytes are materialised now and the cache file is deleted
     * after the layer is written.
     */
    private fun decodeParallaxSource(source: String): Bitmap {
        if (!source.startsWith("http://") && !source.startsWith("https://")) {
            return ParallaxSources.decode(context, source, PARALLAX_MAX_DIMENSION)
        }

        val temporary = File.createTempFile("wallflow-parallax-", ".img", context.cacheDir)
        try {
            val connection = URL(source).openConnection()
            connection.connectTimeout = NETWORK_TIMEOUT_MS
            connection.readTimeout = NETWORK_TIMEOUT_MS
            try {
                if (connection is HttpURLConnection) {
                    connection.instanceFollowRedirects = true
                    connection.requestMethod = "GET"
                }
                connection.inputStream.use { input ->
                    FileOutputStream(temporary).use { output ->
                        input.copyTo(output, CLIP_COPY_BUFFER)
                    }
                }
            } finally {
                (connection as? HttpURLConnection)?.disconnect()
            }
            return ParallaxSources.decode(context, temporary.absolutePath, PARALLAX_MAX_DIMENSION)
        } finally {
            temporary.delete()
        }
    }

    /** The live wallpaper component the 光栅 engine owns. */
    private fun parallaxComponent(): ComponentName =
        ComponentName(context, ParallaxWallpaperService::class.java)

    /**
     * Whether the system currently shows [ParallaxWallpaperService].
     *
     * `WallpaperManager.getWallpaperInfo()` is authoritative whenever the OS
     * answers: another component (or no live wallpaper) is a definitive "no".
     * Only when that read fails outright does the engine's bind stamp stand in,
     * which is the OEM case where `QUERY_WALLPAPER` is declared but not honoured.
     */
    private fun parallaxSelected(): Boolean =
        ParallaxWallpaperService.isSelected(context)

    /**
     * The answer [setParallaxWallpaper] resolves once the stack is stored.
     *
     * The store itself always succeeded, so `ok` is always `true` here.
     * [selected] is the direct-bind / current-wallpaper verdict, and
     * `needsPick` is its inverse: when the OS refused the direct bind
     * (`SecurityException` / `NoSuchMethodException` /
     * `InvocationTargetException`) the stack is stored but the user still has to
     * confirm WallFlow in the system live-wallpaper picker, so `needsPick` is
     * `true` and JS calls [openParallaxPicker]. This is the same
     * `ok | needsPick` contract `src/native/wallpaper.ts` normalises.
     */
    private fun parallaxAnswer(count: Int, selected: Boolean): WritableMap {
        return Arguments.createMap().apply {
            putBoolean("ok", true)
            putBoolean("selected", selected)
            putBoolean("needsPick", !selected)
            putString("status", if (selected) "selected" else NEEDS_USER_PICK)
            putBoolean("pickerOpened", false)
            putString("method", if (selected) "set-wallpaper-component" else "picker-required")
            putInt("count", count)
            // The engine is offered as a lock-screen feature, but Android paints
            // a live wallpaper on both surfaces — the UI copy must say so.
            putString("scope", "lock")
            putBoolean("appliesToBothSurfaces", true)
            putString("component", componentText(parallaxComponent()))
        }
    }

    /** The answer [openParallaxPicker] resolves right after the picker opens. */
    private fun parallaxPickerAnswer(): WritableMap {
        val selected = parallaxSelected()
        return Arguments.createMap().apply {
            putBoolean("ok", true)
            putBoolean("selected", selected)
            putBoolean("needsPick", !selected)
            putString("status", if (selected) "selected" else NEEDS_USER_PICK)
            putString("scope", "lock")
            putBoolean("appliesToBothSurfaces", true)
            putString("component", componentText(parallaxComponent()))
        }
    }

    /**
     * A 光栅 layer that could not be read or stored; the message is the
     * JS-facing `E_PARALLAX_SOURCE` reason.
     */
    private class ParallaxSourceException(
        detail: String,
        cause: Throwable? = null
    ) : IOException(detail, cause)

    // ------------------------------------------------------------ live playback

    /**
     * Makes [uri] the clip the live wallpaper plays, and resolves `true` once it
     * is stored.
     *
     * Kept as the clip-only form of [setLiveWallpaper]: a caller that picked a
     * bare video has no still to store, so the poster frame extracted from the
     * clip is the fallback the service paints. The new call is the one that also
     * carries the still and reports whether the system picked the service up.
     *
     * The work runs on a background thread: copying a multi-megabyte clip and
     * decoding a frame would otherwise stall the bridge. The promise rejects
     * with `E_LIVE_WALLPAPER_SOURCE` when the clip cannot be read and
     * `E_LIVE_WALLPAPER_PERMISSION` when the grant is missing. The system only
     * starts playing it once the live wallpaper is selected, so the app should
     * call [openLiveWallpaperPicker] after this resolves.
     */
    @ReactMethod
    fun setLiveWallpaperVideo(uri: String, promise: Promise) {
        guardedReactMethod("setLiveWallpaperVideo", promise) {
            setLiveWallpaperVideoInternal(uri, promise)
        }
    }

    private fun setLiveWallpaperVideoInternal(uri: String, promise: Promise) {
        val trimmed = uri.trim()
        if (trimmed.isEmpty()) {
            promise.reject("E_LIVE_WALLPAPER_SOURCE", "视频地址为空，无法设置为动态壁纸")
            return
        }

        Thread {
            try {
                storeLivePair(trimmed, "")
                settle { promise.resolve(true) }
            } catch (error: SecurityException) {
                Log.e(TAG, "no permission to read the live clip", error)
                settle {
                    promise.reject(
                        "E_LIVE_WALLPAPER_PERMISSION",
                        "没有读取视频的权限：${describe(error)}",
                        error
                    )
                }
            } catch (error: Exception) {
                Log.e(TAG, "could not store the live clip", error)
                settle {
                    promise.reject(
                        "E_LIVE_WALLPAPER_SOURCE",
                        "无法读取视频：${describe(error)}",
                        error
                    )
                }
            } catch (error: Throwable) {
                // An Error must not escape the worker thread.
                Log.e(TAG, "could not store the live clip", error)
                WallflowCrashLog.record(
                    context,
                    error,
                    "WallpaperModule.setLiveWallpaperVideo"
                )
                settle {
                    promise.reject(
                        "E_LIVE_WALLPAPER_SOURCE",
                        "无法读取视频：${describe(error)}",
                        error
                    )
                }
            }
        }.start()
    }

    /**
     * "Set as live wallpaper": stores the clip the live wallpaper plays and the
     * still it falls back to, then reports whether the system actually shows
     * this app's live wallpaper.
     *
     * **Two bridge arguments, matching the JS call exactly.** React Native
     * fixes the JavaScript argument count from the Java method signature
     * (`TurboModuleInteropUtils.getJsArgCount`), so the exported method declares
     * the same `(videoUri, stillUri)` pair that `src/native/wallpaper.ts` and
     * the preview send. A one-argument JS call against this signature throws
     * `TurboModule method setLiveWallpaper called with 1 arguments (expected 2)`
     * — the arity crash the old build hit; JS must pass both values even when
     * the still is empty.
     *
     * `stillUri` may be `""`; when it is, the still is derived from the same
     * wallpaper record instead of being dropped: a still already stored for
     * exactly this clip is kept, otherwise the poster frame extracted from the
     * clip becomes the still, so the service always has a frame to paint when
     * the clip is missing or cannot play.
     *
     * Android has a hidden `WallpaperManager.setWallpaperComponent` for selecting
     * a `WallpaperService` programmatically, reached reflectively through
     * [LiveWallpaperBinder]. It is usually refused — stock Android hides it from
     * non-SDK access and gates it behind the signature-only
     * `SET_WALLPAPER_COMPONENT` permission — so this method does both things the
     * two audiences need:
     *
     *  - **stores** the pair in [WallflowLiveWallpaperService.PREFS_NAME]
     *    (`clip`, `poster`, `still`). The clip is copied into app storage when
     *    its grant is not persistable, the poster is the clip's first frame and
     *    the still is the user's photo, re-encoded to `files/live/still.jpg`.
     *    Storing all three is what lets the service keep showing the photo (not
     *    a black screen) when the clip is missing, unreadable or undecodable.
     *  - **binds the service directly** ([bindLiveWallpaperDirectly]) once the
     *    pair is committed. When that returns normally the resolved `needsPick`
     *    is `false` and JS reports 已设为动态壁纸 without ever opening the system
     *    panel; a `SecurityException` / `NoSuchMethodException` /
     *    `InvocationTargetException` / `IllegalArgumentException` (the normal
     *    outcome on stock Android, where the hidden method is blocked and
     *    `SET_WALLPAPER_COMPONENT` is signature-only) leaves `needsPick` true, and
     *    JS then calls [openLiveWallpaperPicker] for the system-panel fallback.
     *    JS can call [canBindLiveDirectly] up front to choose the UX.
     *  - **reports the state** as a small map, `{ ok, needsPick, status }`:
     *    `ok` is "the pair is stored", `needsPick` is "the user still has to
     *    confirm WallFlow in the system picker", and `status` repeats the old
     *    `selected` / `needs_user_pick` code so JS that branches on `status`
     *    keeps working. A stored wallpaper the system has not selected yet
     *    resolves this map — that is a normal state, not a failure: the clip is
     *    already stored, and the service starts playing it as soon as the user
     *    confirms.
     *
     * Rejects with `E_LIVE_WALLPAPER_SOURCE` when the clip cannot be read,
     * `E_LIVE_WALLPAPER_PERMISSION` when its grant is gone,
     * `E_LIVE_WALLPAPER_STORE` when the preferences cannot be written and
     * `E_LIVE_WALLPAPER_MEMORY` when the sources are too large to decode.
     */
    @ReactMethod
    fun setLiveWallpaper(videoUri: String, stillUri: String, promise: Promise) {
        guardedReactMethod("setLiveWallpaper", promise) {
            setLiveWallpaperInternal(videoUri, stillUri, promise)
        }
    }

    private fun setLiveWallpaperInternal(videoUri: String, stillUri: String, promise: Promise) {
        // Read every value on the bridge thread: the worker below only ever sees
        // plain Kotlin strings, never a live bridge object.
        val clipSource = videoUri.trim()
        val stillSource = stillUri.trim()
        if (clipSource.isEmpty()) {
            promise.reject("E_LIVE_WALLPAPER_SOURCE", "视频地址为空，无法设置为动态壁纸")
            return
        }

        Thread {
            try {
                val stored = storeLivePair(clipSource, stillSource)
                // Fast path, right after the pair is committed: ask the OS to
                // bind the service itself. A normal return means the launcher
                // already paints the clip, so the answer is ok / needsPick=false
                // and the app never opens the system panel.
                val bound = bindLiveWallpaperDirectly()
                val state = if (bound) {
                    stored.copy(selected = true, detectedBy = "set-wallpaper-component")
                } else {
                    stored
                }
                // Selected or not, the pair is stored: the answer is the state,
                // not a failure. `needsPick` is what JS opens the picker from.
                Log.i(
                    TAG,
                    "live wallpaper stored: selected=${state.selected} " +
                        "needsPick=${!state.selected} direct=$bound component=${state.component}"
                )
                settle { promise.resolve(state.toMap()) }
            } catch (error: OutOfMemoryError) {
                Log.e(TAG, "the live wallpaper sources are too large", error)
                settle {
                    promise.reject(
                        "E_LIVE_WALLPAPER_MEMORY",
                        "素材过大，无法设置为动态壁纸"
                    )
                }
            } catch (error: SecurityException) {
                Log.e(TAG, "no permission to read the live wallpaper sources", error)
                settle {
                    promise.reject(
                        "E_LIVE_WALLPAPER_PERMISSION",
                        "没有读取素材的权限：${describe(error)}",
                        error
                    )
                }
            } catch (error: IOException) {
                Log.e(TAG, "could not store the live wallpaper", error)
                settle {
                    promise.reject(
                        "E_LIVE_WALLPAPER_STORE",
                        "无法保存动态壁纸：${describe(error)}",
                        error
                    )
                }
            } catch (error: Exception) {
                Log.e(TAG, "could not store the live wallpaper", error)
                settle {
                    promise.reject(
                        "E_LIVE_WALLPAPER_SOURCE",
                        "无法读取素材：${describe(error)}",
                        error
                    )
                }
            } catch (error: Throwable) {
                // Never let an Error escape the worker thread.
                Log.e(TAG, "could not store the live wallpaper", error)
                WallflowCrashLog.record(context, error, "WallpaperModule.setLiveWallpaper")
                settle {
                    promise.reject(
                        "E_LIVE_WALLPAPER_SOURCE",
                        "无法读取素材：${describe(error)}",
                        error
                    )
                }
            }
        }.start()
    }

    /**
     * Stores the `(clip, still)` pair of a "set as live wallpaper" request and
     * returns the state [setLiveWallpaper] / [setLiveWallpaperVideo] report.
     *
     * Runs on a worker thread: it copies the clip, extracts its poster and
     * re-encodes the still. The order matters: the poster is extracted first
     * because it is what [resolveLiveStill] derives the still from when the
     * caller had no photo of its own.
     */
    private fun storeLivePair(clipSource: String, stillSource: String): LiveWallpaperState {
        val clip = prepareLiveClip(clipSource)
        val poster = captureLivePoster(clip)
        val still = resolveLiveStill(stillSource, clip, poster)

        val editor = WallflowLiveWallpaperService.prefs(context).edit()
            .putString(WallflowLiveWallpaperService.KEY_CLIP, clip)
        if (poster != null) {
            editor.putString(WallflowLiveWallpaperService.KEY_POSTER, poster.absolutePath)
        } else {
            editor.remove(WallflowLiveWallpaperService.KEY_POSTER)
        }
        if (still.isNotEmpty()) {
            editor.putString(WallflowLiveWallpaperService.KEY_STILL, still)
        } else {
            editor.remove(WallflowLiveWallpaperService.KEY_STILL)
        }
        // commit(), not apply(): this runs on the worker thread and the wallpaper
        // service must find the pair even if the process is killed the moment the
        // promise resolves.
        if (!editor.commit()) {
            throw IOException("无法保存动态壁纸设置")
        }
        Log.i(
            TAG,
            "live wallpaper stored: clip=$clip still=${still.ifEmpty { "none" }} " +
                "poster=${poster?.absolutePath ?: "none"}"
        )
        return liveWallpaperState(clip, still, poster?.absolutePath.orEmpty())
    }

    /**
     * The still the live wallpaper falls back to when the clip is gone.
     *
     * An explicit [stillSource] — the `stillUri` argument of [setLiveWallpaper]
     * — wins. A caller that passes `""` for the still (or uses
     * [setLiveWallpaperVideo]) gets the still derived from the same wallpaper
     * record instead of losing the fallback:
     *
     *  - a still already stored for exactly this [clip] is kept: re-setting the
     *    same wallpaper must not replace the user's photo with a video frame;
     *  - otherwise the [poster] just extracted from [clip] becomes the still,
     *    so a clip-only call still has a decodable frame to paint.
     *
     * Best effort: a photo the decoder cannot read (or one too large to decode)
     * is logged and falls through to the poster, because the clip itself is
     * fine and the wallpaper must still be set. "" is returned only when there
     * is neither a usable still nor a poster, which is the one case the
     * service's placeholder frame is for.
     */
    private fun resolveLiveStill(stillSource: String, clip: String, poster: File?): String {
        if (stillSource.isNotEmpty()) {
            val prepared = try {
                prepareLiveStill(stillSource)
            } catch (error: OutOfMemoryError) {
                // A 40 MP photo decoded whole is an Error, not an Exception. The
                // poster already covers the fallback, so this must not take the
                // worker thread down.
                Log.w(TAG, "the still is too large to store; the poster will stand in", error)
                ""
            } catch (error: Exception) {
                Log.w(TAG, "could not store the live wallpaper still; the poster will stand in", error)
                ""
            }
            if (prepared.isNotEmpty()) return prepared
        }

        val stored = WallflowLiveWallpaperService.still(context).trim()
        // The prefs are still the *previous* record here; an equal clip means the
        // caller re-set the same wallpaper, so its stored still is still right.
        val sameRecord = WallflowLiveWallpaperService.clip(context).trim() == clip
        if (sameRecord && stored.isNotEmpty() && File(stored).isFile) {
            Log.i(TAG, "keeping the still already stored for this wallpaper: $stored")
            return stored
        }
        Log.i(TAG, "no still supplied; deriving it from the clip's poster frame")
        return poster?.absolutePath.orEmpty()
    }

    /**
     * Whether this app's [WallflowLiveWallpaperService] is the wallpaper the
     * system currently shows, and what storage holds for it.
     *
     * The verdict comes from [liveSelection], the same helper behind
     * [isLiveWallpaperSelected], so the answer [setLiveWallpaper] resolves and
     * the answer JS can poll never disagree:
     *
     *  - `WallpaperManager.getWallpaperInfo()` is authoritative whenever the OS
     *    answers. A non-null info of another component is a definitive "no"; a
     *    null info from a successful read means the user is on a still image,
     *    which is also "no" — that is what stops a cancelled picker (whose
     *    preview may already have bound this service) from reporting 已启用.
     *  - Only when that read fails outright does the service's own evidence
     *    stand in: its engine stamped
     *    [WallflowLiveWallpaperService.KEY_ENGINE_BOUND_AT] when the system
     *    bound it, and the app stamped
     *    [WallflowLiveWallpaperService.KEY_PICK_REQUESTED_AT] when it opened the
     *    picker. A bind *after* the last pick request then means the user
     *    confirmed.
     */
    private fun liveWallpaperState(clip: String, still: String, poster: String): LiveWallpaperState {
        val (selected, detectedBy) = liveSelection()
        return LiveWallpaperState(
            selected = selected,
            clip = clip,
            still = still,
            poster = poster,
            component = componentText(liveComponent()),
            detectedBy = detectedBy
        )
    }

    /** `com.wallflow/com.wallflow.WallflowLiveWallpaperService`, for logs and JS. */
    private fun componentText(component: ComponentName): String =
        "${component.packageName}/${component.className}"

    /**
     * Re-encodes [source] into `files/live/still.jpg` and returns its path.
     *
     * The still is the frame the live wallpaper shows when the clip is gone, so it
     * has to survive the provider grant and a reboot exactly like the clip does:
     * a private JPEG is the only shape every entry point can read later. A source
     * that is itself a video has no still and resolves `""`.
     */
    private fun prepareLiveStill(source: String): String {
        if (isVideoSource(source)) return ""

        val decoded = loadBitmap(source)
        try {
            val scaled = scaleDown(decoded, MAX_STILL_WIDTH)
            try {
                val directory = liveDirectory()
                val target = File(directory, LIVE_STILL_NAME)
                val temporary = File(directory, "$LIVE_STILL_NAME.tmp")
                try {
                    FileOutputStream(temporary).use { output ->
                        if (!scaled.compress(Bitmap.CompressFormat.JPEG, STILL_QUALITY, output)) {
                            throw IOException("无法编码动态壁纸的静态备用图")
                        }
                    }
                    if (!temporary.renameTo(target)) {
                        // renameTo fails on some file systems; a copy still leaves
                        // the service with a complete still either way.
                        temporary.copyTo(target, overwrite = true)
                        temporary.delete()
                    }
                } catch (error: Exception) {
                    temporary.delete()
                    throw error
                }
                return target.absolutePath
            } finally {
                if (scaled !== decoded && !scaled.isRecycled) scaled.recycle()
            }
        } finally {
            if (!decoded.isRecycled) decoded.recycle()
        }
    }

    /** Whether [source] names a video rather than a still. */
    private fun isVideoSource(source: String): Boolean {
        val path = source.substringBefore('?').substringBefore('#').lowercase()
        return VIDEO_EXTENSIONS.any { extension -> path.endsWith(extension) }
    }

    /**
     * Turns [source] into the string the wallpaper service opens later.
     *
     * Every live clip is materialised into `files/live/clip-<time>.<ext>` and the
     * service only ever receives that private, durable absolute path:
     *
     *  - `content://` — validated now and always copied. Even a persistable
     *    grant belongs to the app, not to the wallpaper's lifetime; storing the
     *    URI instead of its bytes leaves the service with an unreadable source
     *    as soon as the grant is gone (or the provider process restarts), which
     *    is exactly the "live wallpaper falls back to the still" symptom.
     *  - `file://` or a plain path — validated and copied unless it already is
     *    one of our own clips. A Motion Photo's extracted MP4 lives in the app
     *    **cache**, which the OS may clear at any time; the wallpaper must not
     *    depend on it.
     *  - `http(s)://` — rejected: a live wallpaper must not depend on a network
     *    fetch every time the launcher becomes visible.
     */
    private fun prepareLiveClip(source: String): String {
        if (source.startsWith("http://") || source.startsWith("https://")) {
            throw IOException("动态壁纸只能播放本地视频：${source.take(120)}")
        }

        if (source.startsWith("content://")) {
            val uri = Uri.parse(source)
            // Read it once now: a pick whose grant is already gone should fail
            // here with a readable error, not freeze the wallpaper later.
            context.contentResolver.openAssetFileDescriptor(uri, "r")?.use { }
                ?: throw IOException("ContentResolver 没有返回视频数据流")
            return copyLiveClip(uri)
        }

        val path = if (source.startsWith("file://")) {
            Uri.parse(source).path ?: throw IOException("视频地址没有文件路径：${source.take(120)}")
        } else {
            source
        }
        val file = File(path)
        if (!file.isFile) throw IOException("视频文件不存在：${source.take(120)}")
        if (!file.canRead()) throw IOException("没有读取视频文件的权限：${source.take(120)}")
        // Re-setting the same wallpaper: the clip already lives in files/live,
        // so keep it rather than copying it over itself (and pruning the copy).
        if (isStoredLiveClip(file)) return file.absolutePath
        return copyLiveFile(file)
    }

    /** True when [file] is one of the clips [copyLiveFile] / [copyLiveClip] persisted. */
    private fun isStoredLiveClip(file: File): Boolean =
        file.parentFile?.absolutePath == liveDirectory().absolutePath &&
            file.name.startsWith(CLIP_PREFIX)

    /** Streams a local clip into `files/live/` and returns its absolute path. */
    private fun copyLiveFile(source: File): String {
        val extension = source.name
            .substringAfterLast('.', "mp4")
            .lowercase(Locale.ROOT)
            .takeIf { suffix -> VIDEO_EXTENSIONS.any { it == ".$suffix" } }
            ?: "mp4"
        val directory = liveDirectory()
        val target = File(directory, "$CLIP_PREFIX${System.currentTimeMillis()}.$extension")
        try {
            FileInputStream(source).use { input ->
                FileOutputStream(target).use { output ->
                    input.copyTo(output, CLIP_COPY_BUFFER)
                }
            }
        } catch (error: Exception) {
            // Never leave a truncated clip behind for the wallpaper to find.
            target.delete()
            throw error
        }
        if (target.length() <= 0L) {
            target.delete()
            throw IOException("视频文件为空")
        }
        pruneLiveClips(target)
        return target.absolutePath
    }

    /** Streams a picked clip into `files/live/clip-<time>.<ext>` and returns its path. */
    private fun copyLiveClip(uri: Uri): String {
        val directory = liveDirectory()
        val target = File(directory, "$CLIP_PREFIX${System.currentTimeMillis()}.${liveExtension(uri)}")
        try {
            context.contentResolver.openInputStream(uri)?.use { input ->
                FileOutputStream(target).use { output ->
                    val buffer = ByteArray(CLIP_COPY_BUFFER)
                    while (true) {
                        val read = input.read(buffer)
                        if (read <= 0) break
                        output.write(buffer, 0, read)
                    }
                }
            } ?: throw IOException("ContentResolver 没有返回视频数据流")
        } catch (error: Exception) {
            // Never leave a truncated clip behind for the wallpaper to find.
            target.delete()
            throw error
        }

        if (target.length() <= 0L) {
            target.delete()
            throw IOException("视频文件为空")
        }
        pruneLiveClips(target)
        return target.absolutePath
    }

    /** The extension MediaPlayer does not need, but a bug report does. */
    private fun liveExtension(uri: Uri): String {
        val mime = try {
            context.contentResolver.getType(uri)
        } catch (error: Exception) {
            Log.w(TAG, "could not read the clip mime type", error)
            null
        }
        return when {
            mime == null -> "mp4"
            mime.contains("webm") -> "webm"
            mime.contains("matroska") -> "mkv"
            mime.contains("3gpp") -> "3gp"
            mime.contains("quicktime") -> "mov"
            else -> "mp4"
        }
    }

    /**
     * Extracts the clip's first (sync) frame and writes it as the poster JPEG
     * the wallpaper service paints before the decoder is ready.
     *
     * Never throws: a clip with no decodable frame resolves null, which leaves
     * the service on its placeholder gradient — clearly logged, never a crash.
     */
    private fun captureLivePoster(source: String): File? {
        val retriever = MediaMetadataRetriever()
        var frame: Bitmap? = null
        try {
            when {
                source.startsWith("content://") || source.startsWith("android.resource://") ->
                    retriever.setDataSource(context, Uri.parse(source))
                else -> retriever.setDataSource(source)
            }
            val extracted = retriever.getFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                ?: retriever.getFrameAtTime()
            frame = extracted
            if (extracted == null) {
                Log.w(TAG, "the live clip has no extractable frame; the placeholder will be used")
                return null
            }

            val scaled = scaleDown(extracted, MAX_POSTER_WIDTH)
            try {
                val directory = liveDirectory()
                val target = File(directory, LIVE_POSTER_NAME)
                val temporary = File(directory, "$LIVE_POSTER_NAME.tmp")
                try {
                    FileOutputStream(temporary).use { output ->
                        if (!scaled.compress(Bitmap.CompressFormat.JPEG, POSTER_QUALITY, output)) {
                            throw IOException("无法编码视频封面")
                        }
                    }
                    if (!temporary.renameTo(target)) {
                        // renameTo fails on some file systems; a copy still leaves
                        // the service with a complete poster either way.
                        temporary.copyTo(target, overwrite = true)
                        temporary.delete()
                    }
                } catch (error: Exception) {
                    temporary.delete()
                    throw error
                }
                return target
            } finally {
                if (scaled !== frame && !scaled.isRecycled) scaled.recycle()
            }
        } catch (error: Exception) {
            // A codec the extractor does not understand is not a reason to fail
            // the whole write: the service falls back to the placeholder frame.
            Log.w(TAG, "could not extract the first frame of the live clip", error)
            return null
        } finally {
            frame?.let { bitmap -> if (!bitmap.isRecycled) bitmap.recycle() }
            try {
                retriever.release()
            } catch (error: Exception) {
                Log.w(TAG, "could not release the frame extractor", error)
            }
        }
    }

    /** Scales [source] down so its longest side is at most [limit]; never up. */
    private fun scaleDown(source: Bitmap, limit: Int): Bitmap {
        val longest = max(source.width, source.height)
        if (limit <= 0 || longest <= 0 || longest <= limit) return source
        val ratio = limit.toDouble() / longest
        val width = (source.width * ratio).roundToInt().coerceAtLeast(1)
        val height = (source.height * ratio).roundToInt().coerceAtLeast(1)
        return Bitmap.createScaledBitmap(source, width, height, true)
    }

    /** `files/live`, created on demand; the wallpaper service reads from here. */
    private fun liveDirectory(): File {
        val directory = File(context.filesDir, LIVE_DIRECTORY)
        if (!directory.isDirectory && !directory.mkdirs()) {
            throw IOException("无法创建动态壁纸目录：${directory.absolutePath}")
        }
        return directory
    }

    /** Keeps storage bounded: every copied clip but [keep] is deleted. */
    private fun pruneLiveClips(keep: File) {
        val directory = keep.parentFile ?: return
        directory.listFiles().orEmpty().forEach { file ->
            if (file.name.startsWith(CLIP_PREFIX) && file.absolutePath != keep.absolutePath) {
                if (!file.delete()) {
                    Log.w(TAG, "could not delete the old live clip: ${file.absolutePath}")
                }
            }
        }
    }

    /**
     * Writes the JSON built by `src/services/backup.ts` into the public
     * Downloads folder as `WallFlow-backup-yyyyMMdd-HHmm.json` and resolves with
     * the display path of the file it created.
     *
     * API 29+ goes through MediaStore, which needs no storage permission and
     * makes the file visible to the Downloads app immediately. Older releases —
     * and a MediaStore insert that fails for any reason — fall back to writing a
     * real file: public Downloads first, then the app's own external files
     * directory, then internal storage, so an export never just disappears.
     */
    @ReactMethod
    fun exportBackup(json: String, promise: Promise) {
        guardedReactMethod("exportBackup", promise) {
            exportBackupInternal(json, promise)
        }
    }

    private fun exportBackupInternal(json: String, promise: Promise) {
        if (json.isBlank()) {
            promise.reject("E_BACKUP_EXPORT", "备份内容为空，无法导出")
            return
        }

        try {
            val fileName = "WallFlow-backup-${backupTimestamp()}.json"
            val bytes = json.toByteArray(Charsets.UTF_8)

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val displayPath = try {
                    writeBackupViaMediaStore(fileName, bytes)
                } catch (error: Exception) {
                    // Scoped storage said no: the file fallback below still works.
                    Log.w(TAG, "MediaStore backup write failed, using a file", error)
                    null
                }
                if (displayPath != null) {
                    promise.resolve(displayPath)
                    return
                }
            }

            val file = writeBackupToStorage(fileName, bytes)
            promise.resolve(file.absolutePath)
        } catch (error: Throwable) {
            Log.e(TAG, "could not export the backup", error)
            promise.reject("E_BACKUP_EXPORT", "导出备份失败：${describe(error)}", error)
        }
    }

    /**
     * Writes the backup built by `src/services/backup.ts` as a real ZIP archive
     * into `Downloads/WallFlow` and resolves with `{ path, media, missing }`.
     *
     * The archive always carries `backup.json` at its root. [mediaJson] is the
     * JSON array of referenced media entries — `{ entry, uri, kind }` with the
     * entry already named `media/<id>.<ext>` — that the JS store built from the
     * wallpapers; every referenced still and Live clip is copied under that
     * entry. A file that cannot be read is reported in `missing` instead of
     * being dropped silently.
     *
     * A non-JSON [mediaJson] is treated as the old `images/` directory path, so
     * a pre-media caller still gets its archive.
     *
     * API 29+ goes through MediaStore (`Download/WallFlow`, no permission
     * needed and visible in the Downloads app immediately). Older releases —
     * and a MediaStore insert that fails for any reason — fall back to a real
     * file: public Downloads/WallFlow first, then the app's external files
     * directory, then internal storage, so an export never just disappears.
     *
     * Runs on a worker thread: building the archive and copying media bytes
     * must not block the bridge.
     */
    @ReactMethod
    fun exportBackupZip(json: String, mediaJson: String?, promise: Promise) {
        guardedReactMethod("exportBackupZip", promise) {
            exportBackupZipInternal(json, mediaJson, promise)
        }
    }

    private fun exportBackupZipInternal(json: String, mediaJson: String?, promise: Promise) {
        if (json.isBlank()) {
            promise.reject("E_BACKUP_EXPORT", "备份内容为空，无法导出")
            return
        }
        val mediaArgument = mediaJson?.trim().orEmpty()

        Thread {
            var archive: File? = null
            try {
                val built = buildBackupZip(json, mediaArgument)
                archive = built.file
                val fileName = "WallFlow-backup-${backupTimestamp()}.zip"
                val displayPath = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    try {
                        writeBackupZipViaMediaStore(fileName, built.file)
                    } catch (error: Exception) {
                        // Scoped storage said no: the file fallback below still works.
                        Log.w(TAG, "MediaStore backup zip write failed, using a file", error)
                        null
                    }
                } else {
                    null
                }
                val path = displayPath
                    ?: writeBackupZipToStorage(fileName, built.file).absolutePath
                Log.i(TAG, "backup zip exported: $path (${built.mediaCount} media file(s))")
                val missing = Arguments.createArray().apply {
                    built.missing.forEach { entry -> pushString(entry) }
                }
                settle {
                    promise.resolve(Arguments.createMap().apply {
                        putString("path", path)
                        putInt("media", built.mediaCount)
                        putArray("missing", missing)
                    })
                }
            } catch (error: OutOfMemoryError) {
                Log.e(TAG, "the backup zip is too large", error)
                settle { promise.reject("E_BACKUP_MEMORY", "备份文件过大，无法导出") }
            } catch (error: Exception) {
                Log.e(TAG, "could not export the backup zip", error)
                settle { promise.reject("E_BACKUP_EXPORT", "导出备份失败：${describe(error)}", error) }
            } catch (error: Throwable) {
                Log.e(TAG, "could not export the backup zip", error)
                WallflowCrashLog.record(context, error, "WallpaperModule.exportBackupZip")
                settle { promise.reject("E_BACKUP_EXPORT", "导出备份失败：${describe(error)}", error) }
            } finally {
                try {
                    archive?.delete()
                } catch (error: Throwable) {
                    Log.w(TAG, "could not delete the temporary backup zip", error)
                }
            }
        }.start()
    }

    /**
     * Builds the same ZIP in the app cache and resolves `{ base64, media,
     * missing }` for a WebDAV upload (`src/services/sync.ts`). No copy is
     * written to Downloads; the temporary archive is deleted after encoding.
     */
    @ReactMethod
    fun createBackupArchiveData(json: String, mediaJson: String?, promise: Promise) {
        guardedReactMethod("createBackupArchiveData", promise) {
            if (json.isBlank()) {
                promise.reject("E_BACKUP_EXPORT", "备份内容为空，无法导出")
                return
            }
            val mediaArgument = mediaJson?.trim().orEmpty()
            Thread {
                var archive: File? = null
                try {
                    val built = buildBackupZip(json, mediaArgument)
                    archive = built.file
                    val bytes = built.file.readBytes()
                    val encoded = Base64.encodeToString(bytes, Base64.NO_WRAP)
                    val missing = Arguments.createArray().apply {
                        built.missing.forEach { entry -> pushString(entry) }
                    }
                    settle {
                        promise.resolve(Arguments.createMap().apply {
                            putString("base64", encoded)
                            putInt("media", built.mediaCount)
                            putArray("missing", missing)
                        })
                    }
                } catch (error: OutOfMemoryError) {
                    Log.e(TAG, "the backup archive is too large", error)
                    settle { promise.reject("E_BACKUP_MEMORY", "备份文件过大，无法导出") }
                } catch (error: Exception) {
                    Log.e(TAG, "could not build the backup archive", error)
                    settle { promise.reject("E_BACKUP_EXPORT", "导出备份失败：${describe(error)}", error) }
                } catch (error: Throwable) {
                    Log.e(TAG, "could not build the backup archive", error)
                    WallflowCrashLog.record(context, error, "WallpaperModule.createBackupArchiveData")
                    settle { promise.reject("E_BACKUP_EXPORT", "导出备份失败：${describe(error)}", error) }
                } finally {
                    try {
                        archive?.delete()
                    } catch (error: Throwable) {
                        Log.w(TAG, "could not delete the temporary backup archive", error)
                    }
                }
            }.start()
        }
    }

    /**
     * Measures the referenced media files (bytes) so backup.json can carry a
     * real `size` for each wallpaper. Never rejects: an unmeasurable source is
     * simply absent from the answer.
     */
    @ReactMethod
    fun measureBackupMedia(mediaJson: String, promise: Promise) {
        guardedReactMethod("measureBackupMedia", promise) {
            val entries = try {
                JSONArray(mediaJson)
            } catch (error: Exception) {
                promise.resolve(Arguments.createArray())
                return
            }
            Thread {
                try {
                    val answer = Arguments.createArray()
                    for (index in 0 until entries.length()) {
                        val item = entries.optJSONObject(index) ?: continue
                        val entry = normalizeBackupEntry(item.optString("entry"))
                        val source = item.optString("uri").trim()
                        if (entry.isEmpty() || source.isEmpty()) continue
                        val size = backupMediaSize(source)
                        if (size < 0L) continue
                        answer.pushMap(Arguments.createMap().apply {
                            putString("entry", entry)
                            putDouble("size", size.toDouble())
                        })
                    }
                    settle { promise.resolve(answer) }
                } catch (error: Throwable) {
                    Log.w(TAG, "could not measure the backup media", error)
                    settle { promise.resolve(Arguments.createArray()) }
                }
            }.start()
        }
    }

    /**
     * Opens the system document picker limited to `application/json` and
     * resolves with the chosen file's contents as a UTF-8 string.
     *
     * A dismissed picker resolves `""` — the JS side (`pickBackupFile` in
     * `src/services/backup.ts`) reads that as a deliberate 已取消, not as a
     * failure, so backing out of the picker never surfaces as an error. Reading
     * happens in [finishImport] once Android delivers the result.
     */
    @ReactMethod
    fun importBackup(promise: Promise) {
        guardedReactMethod("importBackup", promise) {
            openBackupPicker(promise)
        }
    }

    /** Alias of [importBackup] for a caller that asks to "pick" a backup file. */
    @ReactMethod
    fun pickBackupFile(promise: Promise) {
        guardedReactMethod("pickBackupFile", promise) {
            openBackupPicker(promise)
        }
    }

    /**
     * Opens the document picker for a ZIP backup, reads the single
     * `backup.json` entry into memory and resolves its UTF-8 text.
     *
     * The picker is `ACTION_OPEN_DOCUMENT` for `application/zip` (with the
     * JSON / generic types some providers report), because the exported backup
     * is a `.zip` — but a plain `.json` backup from an older build stays
     * importable: the document is sniffed by its `PK` header, and a document
     * that is not a ZIP is read as JSON text instead. Either way a dismissed
     * picker resolves `""`, which JS reads as a deliberate 已取消.
     *
     * The archive is first copied to a bounded cache file (64MB), then opened
     * with [ZipFile] so only the target entry is inflated. `backup.json` is
     * capped at 32MB uncompressed while it is read, which rejects a zip bomb
     * without inflating any other entry. Runs on a worker thread; a reload
     * settles through [settle], so a late answer never throws out of it.
     */
    @ReactMethod
    fun importBackupZip(promise: Promise) {
        guardedReactMethod("importBackupZip", promise) {
            openBackupZipPicker(promise, false)
        }
    }

    /**
     * The media-aware picker used by `src/services/backup.ts`: reads the picked
     * ZIP (or plain JSON), extracts every `media/` entry into app storage and
     * resolves `{ backupJson, media: [{ entry, uri }], missing, ignoredEntries }`.
     * A dismissed picker still resolves `""`.
     */
    @ReactMethod
    fun importBackupArchive(promise: Promise) {
        guardedReactMethod("importBackupArchive", promise) {
            openBackupZipPicker(promise, true)
        }
    }

    /**
     * The WebDAV download path (`src/services/sync.ts`): the ZIP arrives as
     * base64, is written to the cache and then handled exactly like
     * [importBackupArchive] (media extracted, JSON returned).
     */
    @ReactMethod
    fun importBackupArchiveData(base64: String, promise: Promise) {
        guardedReactMethod("importBackupArchiveData", promise) {
            val encoded = base64.trim()
            if (encoded.isEmpty()) {
                promise.reject("E_BACKUP_READ", "备份文件为空")
                return
            }
            Thread {
                var cached: File? = null
                try {
                    val bytes = Base64.decode(encoded, Base64.DEFAULT)
                    if (bytes.isEmpty()) {
                        throw BackupZipException("E_BACKUP_READ", "备份文件为空")
                    }
                    if (bytes.size.toLong() > BACKUP_MAX_ARCHIVE_BYTES) {
                        throw BackupZipException(
                            "E_BACKUP_READ",
                            "备份文件超过 ${BACKUP_MAX_ARCHIVE_BYTES / (1024 * 1024)}MB"
                        )
                    }
                    val file = File.createTempFile("wallflow-backup-", ".zip", context.cacheDir)
                    cached = file
                    FileOutputStream(file).use { it.write(bytes) }
                    val imported = readBackupArchive(file)
                    settle { promise.resolve(imported) }
                } catch (error: BackupZipException) {
                    Log.e(TAG, "could not read the downloaded backup", error)
                    settle {
                        promise.reject(
                            error.code,
                            error.message ?: "读取备份失败",
                            error
                        )
                    }
                } catch (error: OutOfMemoryError) {
                    Log.e(TAG, "the downloaded backup is too large", error)
                    settle { promise.reject("E_BACKUP_MEMORY", "备份文件过大，无法读取") }
                } catch (error: IllegalArgumentException) {
                    Log.e(TAG, "the downloaded backup is not valid base64", error)
                    settle { promise.reject("E_BACKUP_READ", "备份数据无效", error) }
                } catch (error: Exception) {
                    Log.e(TAG, "could not read the downloaded backup", error)
                    settle {
                        promise.reject("E_BACKUP_READ", "读取备份文件失败：${describe(error)}", error)
                    }
                } catch (error: Throwable) {
                    Log.e(TAG, "could not read the downloaded backup", error)
                    WallflowCrashLog.record(context, error, "WallpaperModule.importBackupArchiveData")
                    settle {
                        promise.reject("E_BACKUP_READ", "读取备份文件失败：${describe(error)}", error)
                    }
                } finally {
                    try {
                        cached?.delete()
                    } catch (error: Throwable) {
                        Log.w(TAG, "could not delete the downloaded backup", error)
                    }
                }
            }.start()
        }
    }

    /** Starts `ACTION_OPEN_DOCUMENT` once, keeping its promise in [pendingImport]. */
    private fun openBackupPicker(promise: Promise) {
        if (pendingImport != null) {
            promise.reject("E_BACKUP_BUSY", "已有一个导入操作在进行中")
            return
        }

        val activity = reactApplicationContext.currentActivity
        if (activity == null) {
            promise.reject("E_BACKUP_ACTIVITY", "当前没有可用的界面，无法打开文件选择器")
            return
        }

        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = BACKUP_MIME
            // Some providers report a backup as text/plain; both stay openable.
            putExtra(Intent.EXTRA_MIME_TYPES, arrayOf(BACKUP_MIME, "text/plain"))
        }

        pendingImport = promise
        try {
            activity.startActivityForResult(intent, REQUEST_OPEN_BACKUP)
        } catch (error: ActivityNotFoundException) {
            pendingImport = null
            Log.e(TAG, "no document picker on this device", error)
            promise.reject("E_BACKUP_PICKER", "设备上没有可用的文件选择器", error)
        } catch (error: Throwable) {
            pendingImport = null
            Log.e(TAG, "could not open the backup picker", error)
            promise.reject("E_BACKUP_PICKER", "无法打开文件选择器：${describe(error)}", error)
        }
    }

    /** Reads the picked document and settles the promise parked by the picker. */
    private fun finishImport(resultCode: Int, data: Intent?) {
        val promise = pendingImport ?: return
        pendingImport = null

        // A dismissed picker resolves "" instead of rejecting: the JS side
        // treats the empty answer as 已取消, so backing out is not an error.
        if (resultCode != Activity.RESULT_OK) {
            promise.resolve("")
            return
        }

        val uri = data?.data
        if (uri == null) {
            // RESULT_OK without a document: nothing was chosen, same as cancel.
            promise.resolve("")
            return
        }

        try {
            val json = context.contentResolver.openInputStream(uri)?.use { stream ->
                stream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            }
            if (json.isNullOrBlank()) {
                promise.reject("E_BACKUP_READ", "备份文件为空")
            } else {
                promise.resolve(json)
            }
        } catch (error: Throwable) {
            Log.e(TAG, "could not read the backup file", error)
            promise.reject("E_BACKUP_READ", "读取备份文件失败：${describe(error)}", error)
        }
    }

    /**
     * Starts `ACTION_OPEN_DOCUMENT` for a ZIP backup once, keeping its promise
     * in [pendingImport]. The extra MIME types let a provider expose a `.json`
     * backup as well, which [readBackupDocument] then sniffs and reads as text.
     */
    private fun openBackupZipPicker(promise: Promise, extractMedia: Boolean) {
        if (pendingImport != null) {
            promise.reject("E_BACKUP_BUSY", "已有一个导入操作在进行中")
            return
        }

        val activity = reactApplicationContext.currentActivity
        if (activity == null) {
            promise.reject("E_BACKUP_ACTIVITY", "当前没有可用的界面，无法打开文件选择器")
            return
        }

        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = BACKUP_ZIP_MIME
            // zip providers disagree on the MIME type, and an older .json backup
            // must stay selectable; the reader sniffs the actual content.
            putExtra(
                Intent.EXTRA_MIME_TYPES,
                arrayOf(
                    BACKUP_ZIP_MIME,
                    "application/x-zip-compressed",
                    "application/octet-stream",
                    BACKUP_MIME,
                    "text/plain"
                )
            )
        }

        pendingImport = promise
        pendingZipExtractsMedia = extractMedia
        try {
            activity.startActivityForResult(intent, REQUEST_OPEN_BACKUP_ZIP)
        } catch (error: ActivityNotFoundException) {
            pendingImport = null
            pendingZipExtractsMedia = false
            Log.e(TAG, "no document picker on this device", error)
            promise.reject("E_BACKUP_PICKER", "设备上没有可用的文件选择器", error)
        } catch (error: Throwable) {
            pendingImport = null
            pendingZipExtractsMedia = false
            Log.e(TAG, "could not open the backup zip picker", error)
            promise.reject("E_BACKUP_PICKER", "无法打开文件选择器：${describe(error)}", error)
        }
    }

    /**
     * Reads the picked ZIP (or JSON) backup and settles the parked promise.
     *
     * A dismissed picker resolves `""`; the archive is copied and inflated on a
     * worker thread, so a 32MB document never stalls the bridge.
     */
    private fun finishZipImport(resultCode: Int, data: Intent?) {
        val promise = pendingImport ?: return
        pendingImport = null
        val extractMedia = pendingZipExtractsMedia
        pendingZipExtractsMedia = false

        if (resultCode != Activity.RESULT_OK) {
            promise.resolve("")
            return
        }

        val uri = data?.data
        if (uri == null) {
            promise.resolve("")
            return
        }

        Thread {
            var cached: File? = null
            try {
                val document = cacheBackupDocument(uri)
                cached = document
                if (extractMedia) {
                    val imported = readBackupArchive(document)
                    settle { promise.resolve(imported) }
                } else {
                    val text = readBackupDocument(document)
                    if (text.isBlank()) {
                        settle { promise.reject("E_BACKUP_READ", "备份文件为空") }
                    } else {
                        settle { promise.resolve(text) }
                    }
                }
            } catch (error: BackupZipException) {
                Log.e(TAG, "could not read the backup archive", error)
                settle {
                    promise.reject(
                        error.code,
                        error.message ?: "读取备份失败",
                        error
                    )
                }
            } catch (error: OutOfMemoryError) {
                Log.e(TAG, "the backup archive is too large", error)
                settle { promise.reject("E_BACKUP_MEMORY", "备份文件过大，无法读取") }
            } catch (error: Exception) {
                Log.e(TAG, "could not read the backup file", error)
                settle {
                    promise.reject("E_BACKUP_READ", "读取备份文件失败：${describe(error)}", error)
                }
            } catch (error: Throwable) {
                Log.e(TAG, "could not read the backup file", error)
                WallflowCrashLog.record(context, error, "WallpaperModule.finishZipImport")
                settle {
                    promise.reject("E_BACKUP_READ", "读取备份文件失败：${describe(error)}", error)
                }
            } finally {
                try {
                    cached?.delete()
                } catch (error: Throwable) {
                    Log.w(TAG, "could not delete the cached backup", error)
                }
            }
        }.start()
    }

    /**
     * Copies the picked document into a cache file, refusing more than
     * [BACKUP_MAX_ARCHIVE_BYTES] before it is ever opened as a ZIP.
     */
    private fun cacheBackupDocument(uri: Uri): File {
        val stream = context.contentResolver.openInputStream(uri)
            ?: throw IOException("ContentResolver 没有返回备份数据流")
        val temporary = File.createTempFile("wallflow-backup-", ".bin", context.cacheDir)
        try {
            stream.use { input ->
                FileOutputStream(temporary).use { output ->
                    val buffer = ByteArray(BACKUP_ZIP_BUFFER)
                    var total = 0L
                    while (true) {
                        val read = input.read(buffer)
                        if (read <= 0) break
                        total += read
                        if (total > BACKUP_MAX_ARCHIVE_BYTES) {
                            throw BackupZipException(
                                "E_BACKUP_READ",
                                "备份文件超过 ${BACKUP_MAX_ARCHIVE_BYTES / (1024 * 1024)}MB"
                            )
                        }
                        output.write(buffer, 0, read)
                    }
                }
            }
            if (temporary.length() <= 0L) {
                throw BackupZipException("E_BACKUP_READ", "备份文件为空")
            }
            return temporary
        } catch (error: Exception) {
            temporary.delete()
            throw error
        }
    }

    /**
     * The backup text of [file]: a ZIP is unzipped from its `backup.json` entry,
     * a plain document (an older `.json` export) is read as UTF-8.
     */
    private fun readBackupDocument(file: File): String {
        if (isZipArchive(file)) return readBackupFromZip(file)
        return file.inputStream().use { input ->
            readBoundedText(input, "E_BACKUP_READ", "备份文件超过 32MB")
        }
    }

    /** Whether [file] starts with the `PK` magic every ZIP archive begins with. */
    private fun isZipArchive(file: File): Boolean = try {
        FileInputStream(file).use { input ->
            val header = ByteArray(2)
            input.read(header) == 2 &&
                header[0] == ZIP_MAGIC_FIRST &&
                header[1] == ZIP_MAGIC_SECOND
        }
    } catch (error: Exception) {
        Log.w(TAG, "could not inspect the backup header", error)
        false
    }

    /**
     * Reads the single `backup.json` entry of [file] into memory.
     *
     * [ZipFile] reads the central directory first and lets only the target
     * entry be inflated, so a bomb hidden in another entry is never expanded.
     * The target itself is capped at [BACKUP_MAX_UNCOMPRESSED_BYTES], both from
     * its declared size and while it is actually read.
     */
    private fun readBackupFromZip(file: File): String {
        try {
            ZipFile(file).use { zip ->
                var match: ZipEntry? = null
                var entries = 0
                val enumeration = zip.entries()
                while (enumeration.hasMoreElements()) {
                    val entry = enumeration.nextElement()
                    entries += 1
                    if (entries > BACKUP_MAX_ENTRIES) {
                        throw BackupZipException("E_BACKUP_ZIP", "备份压缩包条目过多")
                    }
                    if (entry.isDirectory || !isBackupJsonEntry(entry.name)) continue
                    if (match != null) {
                        throw BackupZipException(
                            "E_BACKUP_ZIP",
                            "备份压缩包包含多个 backup.json"
                        )
                    }
                    match = entry
                }

                val entry = match
                    ?: throw BackupZipException("E_BACKUP_ZIP", "备份压缩包中没有 backup.json")
                if (entry.size > BACKUP_MAX_UNCOMPRESSED_BYTES) {
                    throw BackupZipException(
                        "E_BACKUP_ZIP",
                        "backup.json 解压后超过 ${BACKUP_MAX_UNCOMPRESSED_BYTES / (1024 * 1024)}MB"
                    )
                }
                zip.getInputStream(entry).use { input ->
                    return readBoundedText(
                        input,
                        "E_BACKUP_ZIP",
                        "backup.json 解压后超过 ${BACKUP_MAX_UNCOMPRESSED_BYTES / (1024 * 1024)}MB"
                    )
                }
            }
        } catch (error: BackupZipException) {
            throw error
        } catch (error: java.util.zip.ZipException) {
            throw BackupZipException("E_BACKUP_ZIP", "备份压缩包已损坏：${describe(error)}", error)
        }
    }

    /** Whether a ZIP entry is the root `backup.json` (a nested one is tolerated). */
    private fun isBackupJsonEntry(name: String): Boolean {
        val normalized = name.replace('\\', '/').trimStart('/')
        return normalized.equals(BACKUP_JSON_ENTRY, ignoreCase = true) ||
            normalized.endsWith("/$BACKUP_JSON_ENTRY", ignoreCase = true)
    }

    /**
     * The media-aware reader behind `importBackupArchive` and
     * `importBackupArchiveData`: a ZIP yields `backup.json` plus every `media/`
     * entry extracted into app storage; a plain `.json` yields its text. The
     * answer is the JS-facing map `{ backupJson, media, missing, ignoredEntries }`.
     */
    private fun readBackupArchive(file: File): WritableMap {
        if (isZipArchive(file)) return readArchiveFromZip(file)
        val text = file.inputStream().use { input ->
            readBoundedText(input, "E_BACKUP_READ", "备份文件超过 32MB")
        }
        if (text.isBlank()) throw BackupZipException("E_BACKUP_READ", "备份文件为空")
        return Arguments.createMap().apply {
            putString("backupJson", text)
            putString("source", "json")
            putArray("media", Arguments.createArray())
            putArray("missing", Arguments.createArray())
            putInt("ignoredEntries", 0)
        }
    }

    /**
     * Reads `backup.json` and extracts every `media/` entry of [file] into the
     * app's backup-media directory. [ZipFile] reads the central directory first,
     * so only the entries we actually want are inflated; each media entry and
     * the total are size-bounded.
     */
    private fun readArchiveFromZip(file: File): WritableMap {
        try {
            ZipFile(file).use { zip ->
                var jsonEntry: ZipEntry? = null
                val mediaEntries = mutableListOf<ZipEntry>()
                var ignored = 0
                var entries = 0
                val enumeration = zip.entries()
                while (enumeration.hasMoreElements()) {
                    val entry = enumeration.nextElement()
                    entries += 1
                    if (entries > BACKUP_MAX_ENTRIES) {
                        throw BackupZipException("E_BACKUP_ZIP", "备份压缩包条目过多")
                    }
                    if (entry.isDirectory) continue
                    val name = normalizeBackupEntry(entry.name)
                    when {
                        isBackupJsonEntry(entry.name) -> {
                            if (jsonEntry != null) {
                                throw BackupZipException(
                                    "E_BACKUP_ZIP",
                                    "备份压缩包包含多个 backup.json"
                                )
                            }
                            jsonEntry = entry
                        }
                        name.startsWith("$BACKUP_MEDIA_ENTRY/") -> mediaEntries.add(entry)
                        else -> ignored += 1
                    }
                }

                val target = jsonEntry
                    ?: throw BackupZipException("E_BACKUP_ZIP", "备份压缩包中没有 backup.json")
                if (target.size > BACKUP_MAX_UNCOMPRESSED_BYTES) {
                    throw BackupZipException(
                        "E_BACKUP_ZIP",
                        "backup.json 解压后超过 ${BACKUP_MAX_UNCOMPRESSED_BYTES / (1024 * 1024)}MB"
                    )
                }
                val backupJson = zip.getInputStream(target).use { input ->
                    readBoundedText(
                        input,
                        "E_BACKUP_ZIP",
                        "backup.json 解压后超过 ${BACKUP_MAX_UNCOMPRESSED_BYTES / (1024 * 1024)}MB"
                    )
                }
                if (backupJson.isBlank()) {
                    throw BackupZipException("E_BACKUP_READ", "备份文件为空")
                }

                val media = Arguments.createArray()
                val missing = Arguments.createArray()
                val directory = backupMediaDirectory()
                val usedNames = mutableSetOf<String>()
                var totalBytes = 0L
                for (entry in mediaEntries) {
                    val normalized = normalizeBackupEntry(entry.name)
                    if (!isSafeBackupMediaEntry(normalized)) {
                        missing.pushString(normalized)
                        continue
                    }
                    if (entry.size > BACKUP_MAX_MEDIA_FILE_BYTES) {
                        missing.pushString(normalized)
                        continue
                    }
                    val targetFile = File(
                        directory,
                        uniqueBackupMediaName(normalized, usedNames)
                    )
                    try {
                        var written = 0L
                        zip.getInputStream(entry).use { input ->
                            FileOutputStream(targetFile).use { output ->
                                val buffer = ByteArray(BACKUP_ZIP_BUFFER)
                                while (true) {
                                    val read = input.read(buffer)
                                    if (read <= 0) break
                                    written += read
                                    totalBytes += read
                                    if (written > BACKUP_MAX_MEDIA_FILE_BYTES ||
                                        totalBytes > BACKUP_MAX_MEDIA_BYTES
                                    ) {
                                        throw IOException("备份媒体超过大小上限")
                                    }
                                    output.write(buffer, 0, read)
                                }
                            }
                        }
                        if (written <= 0L) throw IOException("备份媒体为空")
                        media.pushMap(Arguments.createMap().apply {
                            putString("entry", normalized)
                            putString("uri", Uri.fromFile(targetFile).toString())
                        })
                    } catch (error: Exception) {
                        targetFile.delete()
                        Log.w(TAG, "could not extract backup media $normalized", error)
                        missing.pushString(normalized)
                    }
                }

                return Arguments.createMap().apply {
                    putString("backupJson", backupJson)
                    putString("source", "zip")
                    putArray("media", media)
                    putArray("missing", missing)
                    putInt("ignoredEntries", ignored)
                }
            }
        } catch (error: BackupZipException) {
            throw error
        } catch (error: java.util.zip.ZipException) {
            throw BackupZipException("E_BACKUP_ZIP", "备份压缩包已损坏：${describe(error)}", error)
        }
    }

    /** App-private folder holding restored media (`files/backup-media`). */
    private fun backupMediaDirectory(): File {
        val directory = File(context.filesDir, BACKUP_MEDIA_DIRECTORY)
        if (!directory.isDirectory && !directory.mkdirs()) {
            throw IOException("无法创建备份媒体目录：${directory.absolutePath}")
        }
        return directory
    }

    /** A safe, unique file name for one extracted media entry. */
    private fun uniqueBackupMediaName(entryName: String, used: MutableSet<String>): String {
        val basename = entryName.substringAfterLast('/')
        val clean = basename
            .filter { character -> character.isLetterOrDigit() || character in "._-" }
            .take(120)
            .ifEmpty { "media-${used.size + 1}" }
        val dot = clean.lastIndexOf('.')
        val stem = if (dot > 0) clean.substring(0, dot) else clean
        val extension = if (dot > 0) clean.substring(dot) else ""
        var candidate = clean
        var suffix = 1
        while (!used.add(candidate)) {
            candidate = "$stem-$suffix$extension"
            suffix += 1
        }
        return candidate
    }

    /** Byte length of a media source, or -1 when it cannot be measured. */
    private fun backupMediaSize(source: String): Long = try {
        when {
            source.startsWith("content://") ||
                source.startsWith("android.resource://") -> {
                context.contentResolver
                    .openAssetFileDescriptor(Uri.parse(source), "r")
                    ?.use { descriptor ->
                        if (descriptor.length >= 0L) descriptor.length else -1L
                    } ?: -1L
            }
            source.startsWith("file://") -> {
                val path = Uri.parse(source).path
                if (path.isNullOrEmpty()) -1L
                else File(path).takeIf { it.isFile }?.length() ?: -1L
            }
            source.startsWith("http://") || source.startsWith("https://") -> -1L
            else -> File(source).takeIf { it.isFile }?.length() ?: -1L
        }
    } catch (error: Exception) {
        -1L
    }

    /**
     * Reads [input] as UTF-8, refusing more than
     * [BACKUP_MAX_UNCOMPRESSED_BYTES] so an archive cannot expand without bound.
     */
    private fun readBoundedText(input: InputStream, code: String, message: String): String {
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(BACKUP_ZIP_BUFFER)
        var total = 0L
        while (true) {
            val read = input.read(buffer)
            if (read <= 0) break
            total += read
            if (total > BACKUP_MAX_UNCOMPRESSED_BYTES) {
                throw BackupZipException(code, message)
            }
            output.write(buffer, 0, read)
        }
        return output.toByteArray().toString(Charsets.UTF_8)
    }

    /** A backup archive that could not be read; [code] is the JS-facing reason. */
    private class BackupZipException(
        val code: String,
        detail: String,
        cause: Throwable? = null
    ) : IOException(detail, cause)

    /**
     * The API 29+ path: insert a `Downloads` entry, stream the JSON into it and
     * only then clear `IS_PENDING`, so the Downloads app never shows a partial
     * file. A failed write deletes the pending entry again.
     */
    @RequiresApi(Build.VERSION_CODES.Q)
    private fun writeBackupViaMediaStore(fileName: String, bytes: ByteArray): String {
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, fileName)
            put(MediaStore.MediaColumns.MIME_TYPE, BACKUP_MIME)
            put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }

        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IOException("MediaStore 没有分配下载条目")
        try {
            resolver.openOutputStream(uri)?.use { it.write(bytes) }
                ?: throw IOException("MediaStore 没有返回写入流")
            val published = ContentValues().apply {
                put(MediaStore.MediaColumns.IS_PENDING, 0)
            }
            resolver.update(uri, published, null, null)
        } catch (error: Exception) {
            // never leave a pending / half-written entry in the Downloads list
            resolver.delete(uri, null, null)
            throw error
        }

        // A second export inside the same minute makes MediaStore rename the
        // entry (`…-1430 (1).json`), so the path reported to JS has to be the
        // name the store really assigned — otherwise the sheet shows a file
        // that does not exist.
        return "${Environment.DIRECTORY_DOWNLOADS}/${storedBackupName(resolver, uri, fileName)}"
    }

    /**
     * The `DISPLAY_NAME` MediaStore stored for [uri], or [fallback] when the
     * store will not answer. Never throws: the export itself already succeeded,
     * and only the reported path depends on this lookup.
     */
    @RequiresApi(Build.VERSION_CODES.Q)
    private fun storedBackupName(
        resolver: ContentResolver,
        uri: Uri,
        fallback: String
    ): String {
        return try {
            resolver.query(
                uri,
                arrayOf(MediaStore.MediaColumns.DISPLAY_NAME),
                null,
                null,
                null
            )?.use { cursor ->
                if (cursor.moveToFirst() && !cursor.isNull(0)) {
                    cursor.getString(0)?.takeIf { it.isNotBlank() } ?: fallback
                } else {
                    fallback
                }
            } ?: fallback
        } catch (error: Exception) {
            Log.w(TAG, "could not read the stored backup name", error)
            fallback
        }
    }

    /**
     * The file fallback: public Downloads when the OS allows it, otherwise the
     * app's external files directory, otherwise internal storage. The first
     * directory that accepts the write wins.
     */
    @Suppress("DEPRECATION")
    private fun writeBackupToStorage(fileName: String, bytes: ByteArray): File {
        val directories = listOfNotNull(
            Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
            context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS),
            File(context.filesDir, "backups")
        )

        var lastFailure: Exception? = null
        for (directory in directories) {
            try {
                if (!directory.isDirectory && !directory.mkdirs()) continue
                val file = File(directory, fileName)
                FileOutputStream(file).use { it.write(bytes) }
                return file
            } catch (error: Exception) {
                lastFailure = error
            }
        }

        throw IOException("没有可写的备份目录", lastFailure)
    }

    /** Result of one backup ZIP build: the cache file plus media bookkeeping. */
    private data class BuiltBackupZip(
        val file: File,
        val mediaCount: Int,
        val missing: List<String>
    )

    /**
     * Builds the ZIP cache file for [exportBackupZip] and
     * [createBackupArchiveData]: `backup.json` at the root, then every
     * referenced media file from [mediaArgument] under its `media/<id>.<ext>`
     * entry. [mediaArgument] is normally the JSON media list; a plain directory
     * path is accepted as the legacy `images/` form.
     *
     * The archive is assembled in the cache directory and only copied to the
     * public destination once it is complete, so a failed export never leaves a
     * half-written ZIP in Downloads.
     */
    private fun buildBackupZip(json: String, mediaArgument: String): BuiltBackupZip {
        val directory = context.cacheDir
        if (!directory.isDirectory && !directory.mkdirs()) {
            throw IOException("无法创建备份缓存目录：${directory.absolutePath}")
        }
        val archive = File.createTempFile("wallflow-backup-", ".zip", directory)
        try {
            val missing = mutableListOf<String>()
            var mediaCount = 0
            ZipOutputStream(BufferedOutputStream(FileOutputStream(archive))).use { zip ->
                zip.putNextEntry(
                    ZipEntry(BACKUP_JSON_ENTRY).apply { time = System.currentTimeMillis() }
                )
                zip.write(json.toByteArray(Charsets.UTF_8))
                zip.closeEntry()
                mediaCount = if (mediaArgument.startsWith("[")) {
                    addBackupMedia(zip, mediaArgument, missing)
                } else {
                    addBackupImages(zip, mediaArgument)
                    0
                }
            }
            if (archive.length() <= 0L) throw IOException("备份压缩包为空")
            return BuiltBackupZip(archive, mediaCount, missing)
        } catch (error: Exception) {
            archive.delete()
            throw error
        }
    }

    /**
     * Adds the referenced media files to [zip] under their explicit entries.
     *
     * Each file is first staged into a cache temp file, so an unreadable source
     * is reported in [missing] instead of leaving a truncated ZIP entry. The
     * count and total byte size are bounded. A write failure aborts the whole
     * export (a corrupt archive must not be reported as a success).
     */
    private fun addBackupMedia(
        zip: ZipOutputStream,
        mediaJson: String,
        missing: MutableList<String>
    ): Int {
        val entries = try {
            JSONArray(mediaJson)
        } catch (error: Exception) {
            throw IOException("备份媒体清单无效", error)
        }
        var added = 0
        var totalBytes = 0L
        for (index in 0 until entries.length()) {
            val item = entries.optJSONObject(index) ?: continue
            val entryName = normalizeBackupEntry(item.optString("entry"))
            val source = item.optString("uri").trim()
            val kind = item.optString("kind", "image").lowercase(Locale.US)
            if (entryName.isEmpty() || source.isEmpty()) {
                missing.add(entryName.ifEmpty { "entry#$index" })
                continue
            }
            if (!isSafeBackupMediaEntry(entryName)) {
                missing.add(entryName)
                continue
            }
            if (added >= BACKUP_MAX_MEDIA) {
                missing.add(entryName)
                continue
            }
            val staged = stageBackupMedia(source, entryName, kind)
            if (staged == null) {
                missing.add(entryName)
                continue
            }
            try {
                if (totalBytes + staged.length() > BACKUP_MAX_MEDIA_BYTES) {
                    missing.add(entryName)
                    continue
                }
                zip.putNextEntry(
                    ZipEntry(entryName).apply { time = System.currentTimeMillis() }
                )
                FileInputStream(staged).use { input ->
                    input.copyTo(zip, BACKUP_ZIP_BUFFER)
                }
                zip.closeEntry()
                added += 1
                totalBytes += staged.length()
            } catch (error: Exception) {
                throw IOException("无法写入备份媒体 $entryName", error)
            } finally {
                staged.delete()
            }
        }
        if (added > 0) Log.i(TAG, "backup zip includes $added media file(s)")
        return added
    }

    /** Copies one referenced still / clip to a cache file, or null when unreadable. */
    private fun stageBackupMedia(source: String, entryName: String, kind: String): File? {
        val temporary = try {
            File.createTempFile("wallflow-media-", ".bin", context.cacheDir)
        } catch (error: Exception) {
            Log.w(TAG, "could not create a backup media temp file", error)
            return null
        }
        try {
            FileOutputStream(temporary).use { output ->
                if (kind == "video") {
                    copyVideoInto(source, output)
                } else {
                    copyImageInto(source, backupImageMime(source, entryName), output)
                }
            }
            if (temporary.length() <= 0L) {
                temporary.delete()
                return null
            }
            return temporary
        } catch (error: Exception) {
            temporary.delete()
            Log.w(TAG, "could not stage backup media $source", error)
            return null
        } catch (error: OutOfMemoryError) {
            temporary.delete()
            Log.e(TAG, "backup media is too large: $source", error)
            return null
        } catch (error: Throwable) {
            temporary.delete()
            Log.w(TAG, "could not stage backup media $source", error)
            return null
        }
    }

    /** The mime used by the re-encode fallback of [copyImageInto]. */
    private fun backupImageMime(source: String, entryName: String): String {
        if (source.startsWith("content://")) {
            try {
                val declared = context.contentResolver.getType(Uri.parse(source))
                if (!declared.isNullOrEmpty() && isConcreteImageMime(declared)) return declared
            } catch (error: Exception) {
                Log.w(TAG, "could not read the media mime for $source", error)
            }
        }
        val extension = entryName.substringAfterLast('.', "").lowercase(Locale.US)
        return when (extension) {
            "png" -> "image/png"
            "webp" -> "image/webp"
            "gif" -> "image/gif"
            "bmp" -> "image/bmp"
            else -> "image/jpeg"
        }
    }

    /** Normalises a ZIP entry name to forward slashes with no root slash. */
    private fun normalizeBackupEntry(raw: String): String =
        raw.replace('\\', '/').trim().trimStart('/')

    /** Only entries under `media/` without traversal segments may be written. */
    private fun isSafeBackupMediaEntry(entryName: String): Boolean {
        if (!entryName.startsWith("$BACKUP_MEDIA_ENTRY/")) return false
        val name = entryName.removePrefix("$BACKUP_MEDIA_ENTRY/")
        if (name.isEmpty()) return false
        val segments = name.split('/')
        if (segments.any { segment -> segment.isEmpty() || segment == "." || segment == ".." }) {
            return false
        }
        return name.none { character -> character == '\u0000' }
    }

    /**
     * Adds the image files of [imagesDir] to [zip] under `images/` — the legacy
     * pre-media layout. Returns the number of files added.
     */
    private fun addBackupImages(zip: ZipOutputStream, imagesDir: String): Int {
        if (imagesDir.isEmpty()) return 0
        val directory = File(imagesDir)
        if (!directory.isDirectory) {
            Log.w(TAG, "backup images directory does not exist: $imagesDir")
            return 0
        }

        val images = directory.listFiles().orEmpty()
            .filter { file -> file.isFile && file.length() > 0L && isBackupImage(file.name) }
            .sortedBy { file -> file.name.lowercase(Locale.US) }
        val usedNames = mutableSetOf<String>()
        var added = 0
        var totalBytes = 0L
        for (image in images) {
            if (added >= BACKUP_MAX_IMAGES) {
                Log.w(TAG, "backup zip image limit (${BACKUP_MAX_IMAGES}) reached")
                break
            }
            if (totalBytes + image.length() > BACKUP_MAX_IMAGE_BYTES) {
                Log.w(TAG, "backup zip image byte limit reached")
                break
            }

            val entryName =
                "$BACKUP_IMAGES_ENTRY/${uniqueBackupImageName(image.name, usedNames)}"
            try {
                zip.putNextEntry(ZipEntry(entryName))
                FileInputStream(image).use { input -> input.copyTo(zip, BACKUP_ZIP_BUFFER) }
                zip.closeEntry()
                added += 1
                totalBytes += image.length()
            } catch (error: Exception) {
                // A partial entry would be a corrupt image inside a valid ZIP.
                throw IOException("无法写入备份图片 ${image.name}", error)
            }
        }
        if (added > 0) Log.i(TAG, "backup zip includes $added image(s)")
        return added
    }

    /** Whether [name] has one of the image extensions the brush knows. */
    private fun isBackupImage(name: String): Boolean {
        val extension = name.substringAfterLast('.', "").lowercase(Locale.US)
        return extension in RAW_COPY_IMAGE_EXTENSIONS
    }

    /** A safe, unique entry name for an image copied into the backup ZIP. */
    private fun uniqueBackupImageName(name: String, used: MutableSet<String>): String {
        val clean = name
            .replace('\\', '/')
            .substringAfterLast('/')
            .filter { character -> character.isLetterOrDigit() || character in "._-" }
            .take(120)
        val base = clean.ifEmpty { "image-${used.size + 1}" }
        val dot = base.lastIndexOf('.')
        val stem = if (dot > 0) base.substring(0, dot) else base
        val extension = if (dot > 0) base.substring(dot) else ""
        var candidate = base
        var suffix = 1
        while (!used.add(candidate)) {
            candidate = "$stem-$suffix$extension"
            suffix += 1
        }
        return candidate
    }

    /**
     * The API 29+ ZIP path: one MediaStore entry in `Download/WallFlow`, streamed
     * from the finished cache archive and published only after the copy.
     */
    @RequiresApi(Build.VERSION_CODES.Q)
    private fun writeBackupZipViaMediaStore(fileName: String, source: File): String {
        val resolver = context.contentResolver
        val relativePath = "${Environment.DIRECTORY_DOWNLOADS}/$BACKUP_FOLDER_NAME"
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, fileName)
            put(MediaStore.MediaColumns.MIME_TYPE, BACKUP_ZIP_MIME)
            put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }

        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IOException("MediaStore 没有分配下载条目")
        try {
            resolver.openOutputStream(uri)?.use { output ->
                FileInputStream(source).use { input ->
                    input.copyTo(output, BACKUP_ZIP_BUFFER)
                }
            } ?: throw IOException("MediaStore 没有返回写入流")
            val published = resolver.update(
                uri,
                ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) },
                null,
                null
            )
            if (published <= 0) throw IOException("MediaStore 没有发布备份压缩包")
        } catch (error: Exception) {
            // Never leave a pending / half-written entry in the Downloads list.
            resolver.delete(uri, null, null)
            throw error
        }

        // A second export inside the same minute makes MediaStore rename the
        // entry, so the reported path has to be the name it really assigned.
        return "$relativePath/${storedBackupName(resolver, uri, fileName)}"
    }

    /**
     * The file fallback for a ZIP backup: public `Downloads/WallFlow` when the
     * OS allows it, then the app's external files directory, then internal
     * storage. The first directory that accepts the copy wins.
     */
    @Suppress("DEPRECATION")
    private fun writeBackupZipToStorage(fileName: String, source: File): File {
        val directories = listOfNotNull(
            File(
                Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                BACKUP_FOLDER_NAME
            ),
            context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)?.let { root ->
                File(root, BACKUP_FOLDER_NAME)
            },
            File(context.filesDir, "backups")
        )

        var lastFailure: Exception? = null
        for (directory in directories) {
            try {
                if (!directory.isDirectory && !directory.mkdirs()) continue
                val target = File(directory, fileName)
                FileInputStream(source).use { input ->
                    FileOutputStream(target).use { output ->
                        input.copyTo(output, BACKUP_ZIP_BUFFER)
                    }
                }
                return target
            } catch (error: Exception) {
                lastFailure = error
            }
        }

        throw IOException("没有可写的备份目录", lastFailure)
    }

    /** `WallFlow-backup-yyyyMMdd-HHmm.json` — local time, minute resolution. */
    private fun backupTimestamp(): String =
        SimpleDateFormat("yyyyMMdd-HHmm", Locale.US).format(Date())

    /**
     * Copies wallpapers into `Pictures/WallFlow` and resolves
     * `{ count, folder }` (`count` is the number of stills, `videos` the number
     * of live clips copied next to them).
     *
     * [idsCsv] names what to export and accepts three shapes:
     *
     *  - **empty** — every wallpaper this install knows: the still of every id
     *    in the native rule index, plus the live wallpaper's stored still and
     *    clip. This is the whole-library export the Settings sheet asks for, so
     *    it never has to send an id list;
     *  - **CSV** of ids / sources (comma, semicolon, newline or tab separated) —
     *    an id from the rule index, or a value that already is a readable
     *    source;
     *  - **JSON array** of records — `[{ id, uri, videoUri }, …]` — which is what
     *    `src/services/backup.ts` sends, because only the JS store knows the
     *    clip behind a live record.
     *
     * A record with a video uri copies the clip **next to** its still with the
     * same basename and a `.mp4` extension, so exporting a live wallpaper
     * reproduces the pair the preview plays instead of the still only.
     *
     * Every CSV entry is resolved in this order:
     *
     *  1. as the key of the id → uri map the native rule scheduler persists
     *     (`syncRules` carries `ids` plus a `uris` map), which is the map of
     *     every wallpaper the JS side has pushed to the background engine; and
     *  2. as a source in its own right — a `content://` / `file://` / `asset:` /
     *     `http(s)://` / `data:` uri, an existing file path or a drawable name —
     *     so a caller can also export an explicit list of images.
     *
     * An id that resolves to neither is skipped and reported in the log; if
     * nothing at all could be exported the promise rejects with
     * `E_EXPORT_WALLPAPERS` instead of claiming a success with `count = 0`.
     *
     * The copy is byte-for-byte when the source can be streamed as an image
     * (`content://`, `file://`, a real path) and a decoded re-encode otherwise
     * (bundled drawables, assets, Metro dev-server urls, inline data). The clip
     * is always a byte-for-byte stream copy. The work runs on a background
     * thread; the promise is settled through [settle], so a reload mid-export
     * never throws out of the worker.
     *
     * API 29+ writes through `MediaStore.Images` / `MediaStore.Video` with
     * `RELATIVE_PATH = Pictures/WallFlow`, so no storage permission is needed
     * and the files appear in the gallery immediately. Older releases write real
     * files instead: public `Pictures/WallFlow` first, then the app's external
     * Pictures directory when the legacy storage grant is missing, so an export
     * never just disappears. The resolved `folder` is the folder the first file
     * really landed in.
     */
    @ReactMethod
    fun exportWallpapers(idsCsv: String, promise: Promise) {
        guardedReactMethod("exportWallpapers", promise) {
            exportWallpapersInternal(idsCsv, promise)
        }
    }

    private fun exportWallpapersInternal(idsCsv: String, promise: Promise) {
        val request = idsCsv.trim()
        Thread {
            try {
                val records = when {
                    request.isEmpty() -> allExportRecords()
                    request.startsWith("[") -> parseExportRecords(request)
                    else -> csvExportRecords(request)
                }
                val outcome = performWallpaperExport(records)
                settle {
                    promise.resolve(Arguments.createMap().apply {
                        putBoolean("ok", true)
                        putInt("count", outcome.count)
                        putInt("videos", outcome.videos)
                        putString("folder", outcome.folder)
                    })
                }
            } catch (error: OutOfMemoryError) {
                Log.e(TAG, "the exported wallpapers are too large", error)
                settle { promise.reject("E_EXPORT_MEMORY", "壁纸过大，无法导出") }
            } catch (error: Exception) {
                Log.e(TAG, "exportWallpapers failed", error)
                settle { promise.reject("E_EXPORT_WALLPAPERS", describe(error), error) }
            } catch (error: Throwable) {
                Log.e(TAG, "exportWallpapers failed", error)
                WallflowCrashLog.record(context, error, "WallpaperModule.exportWallpapers")
                settle { promise.reject("E_EXPORT_WALLPAPERS", describe(error), error) }
            }
        }.start()
    }

    /**
     * Compatibility entry point for the 导出壁纸 row of `SettingsScreen.tsx`,
     * which probes `WallpaperModule.exportWallpapersToDownloads` and calls it
     * with the whole library as `{ uri, name }` items.
     *
     * It maps those items to [ExportRecord]s (an optional `videoUri` is honoured
     * when a caller has one), and an **empty list means every wallpaper**, so
     * the row is a one-tap whole-library export that does not have to know the
     * id list. Resolves the number of wallpapers written — the `number` the
     * sheet already renders as `已导出 N 张`.
     */
    @ReactMethod
    fun exportWallpapersToDownloads(items: ReadableArray?, promise: Promise) {
        guardedReactMethod("exportWallpapersToDownloads", promise) {
            exportWallpapersToDownloadsInternal(items, promise)
        }
    }

    private fun exportWallpapersToDownloadsInternal(items: ReadableArray?, promise: Promise) {
        val records = mutableListOf<ExportRecord>()
        try {
            if (items != null) {
                for (index in 0 until items.size()) {
                    val map = try {
                        if (items.getType(index) == ReadableType.Map) items.getMap(index) else null
                    } catch (error: Throwable) {
                        null
                    }
                    val source = map?.let { entry -> firstExportText(entry, EXPORT_STILL_KEYS) }.orEmpty()
                    if (source.isEmpty()) continue
                    records.add(
                        ExportRecord(
                            id = map?.let { entry -> exportText(entry, "id") }.orEmpty(),
                            still = source,
                            videoUri = map
                                ?.let { entry -> firstExportText(entry, EXPORT_VIDEO_KEYS) }
                                .orEmpty()
                        )
                    )
                }
            }
        } catch (error: Throwable) {
            Log.w(TAG, "could not read the export items", error)
        }

        Thread {
            try {
                val selected = if (records.isEmpty()) allExportRecords() else records
                val outcome = performWallpaperExport(selected)
                settle { promise.resolve(outcome.count) }
            } catch (error: OutOfMemoryError) {
                Log.e(TAG, "the exported wallpapers are too large", error)
                settle { promise.reject("E_EXPORT_MEMORY", "壁纸过大，无法导出") }
            } catch (error: Exception) {
                Log.e(TAG, "exportWallpapersToDownloads failed", error)
                settle { promise.reject("E_EXPORT_WALLPAPERS", describe(error), error) }
            } catch (error: Throwable) {
                Log.e(TAG, "exportWallpapersToDownloads failed", error)
                WallflowCrashLog.record(
                    context,
                    error,
                    "WallpaperModule.exportWallpapersToDownloads"
                )
                settle { promise.reject("E_EXPORT_WALLPAPERS", describe(error), error) }
            }
        }.start()
    }

    /** One wallpaper to export: its still, plus the live clip when it has one. */
    private data class ExportRecord(
        val id: String,
        val still: String,
        val videoUri: String
    )

    /** What one export batch really wrote. */
    private data class ExportOutcome(
        val count: Int,
        val videos: Int,
        val folder: String
    )

    /**
     * Every wallpaper this install can name from native state alone, which is
     * what an empty `idsCsv` exports:
     *
     *  - every id → uri entry in the persisted rule index, and
     *  - the live wallpaper's stored still (the poster frame when the record had
     *    no photo of its own), with its clip attached.
     *
     * The still is the key, so a wallpaper the rules reference and the live
     * wallpaper are never written twice.
     */
    private fun allExportRecords(): List<ExportRecord> {
        val records = LinkedHashMap<String, ExportRecord>()
        knownWallpaperSources().forEach { (id, source) ->
            if (source.isNotEmpty() && !records.containsKey(source)) {
                records[source] = ExportRecord(id, source, "")
            }
        }

        val clip = WallflowLiveWallpaperService.clip(context).trim()
        val still = WallflowLiveWallpaperService.still(context).trim()
        val poster = WallflowLiveWallpaperService.poster(context).trim()
        val liveStill = if (still.isNotEmpty()) still else poster
        if (liveStill.isNotEmpty()) {
            records[liveStill] = ExportRecord("live", liveStill, clip)
        }
        return records.values.toList()
    }

    /**
     * The JSON-record shape: `[{ id?, uri, videoUri? }, …]`. Unknown shapes and
     * entries without a still are skipped; a broken document throws, and the
     * caller reports it as a failed export instead of writing a partial batch.
     */
    private fun parseExportRecords(json: String): List<ExportRecord> {
        val array = JSONArray(json)
        val records = mutableListOf<ExportRecord>()
        for (index in 0 until array.length()) {
            when (val entry = array.opt(index)) {
                is String -> {
                    val source = entry.trim()
                    if (source.isNotEmpty()) records.add(ExportRecord("", source, ""))
                }
                is JSONObject -> {
                    val source = firstExportText(entry, EXPORT_STILL_KEYS)
                    if (source.isEmpty()) continue
                    records.add(
                        ExportRecord(
                            id = exportText(entry, "id"),
                            still = source,
                            videoUri = firstExportText(entry, EXPORT_VIDEO_KEYS)
                        )
                    )
                }
                else -> Unit
            }
        }
        return records
    }

    /**
     * The CSV shape. A token that resolves to the live wallpaper's own still (or
     * its poster) carries the stored clip, so even a plain id list exports a
     * live wallpaper as the still + clip pair.
     */
    private fun csvExportRecords(csv: String): List<ExportRecord> {
        val known = knownWallpaperSources()
        val clip = WallflowLiveWallpaperService.clip(context).trim()
        val liveStills = setOf(
            WallflowLiveWallpaperService.still(context).trim(),
            WallflowLiveWallpaperService.poster(context).trim()
        ).filter { source -> source.isNotEmpty() }.toSet()

        return csv.split(',', ';', '\n', '\r', '\t')
            .map { token -> token.trim() }
            .filter { token -> token.isNotEmpty() }
            .distinct()
            .mapNotNull { token ->
                val source = resolveWallpaperSource(token, known) ?: return@mapNotNull null
                val video = if (clip.isNotEmpty() && source in liveStills) clip else ""
                ExportRecord(token, source, video)
            }
    }

    /**
     * Writes [records] into the export folder and returns what really landed.
     *
     * A live record's still is written first, then its clip is streamed into the
     * same folder under the same basename (`.mp4`). A failed clip is logged and
     * never undoes the still or aborts the batch — the wallpaper export itself
     * succeeded, the moving half is the optional extra.
     */
    private fun performWallpaperExport(records: List<ExportRecord>): ExportOutcome {
        val distinct = records.distinctBy { record -> record.still }
        if (distinct.isEmpty()) {
            throw IOException("没有可导出的壁纸：没有找到可用的壁纸记录")
        }

        val useMediaStore = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
        val stamp = System.currentTimeMillis()
        var folder = if (useMediaStore) {
            EXPORT_RELATIVE_PATH
        } else {
            publicPicturesFolder().absolutePath
        }
        var exported = 0
        var videos = 0
        var lastFailure: Throwable? = null

        distinct.forEachIndexed { index, record ->
            val mime = imageMimeOf(record.still)
            val extension = extensionForImageMime(mime)
            val baseName = "$EXPORT_PREFIX$stamp-${index + 1}"
            var stillFolder = folder
            try {
                if (useMediaStore) {
                    writeExportViaMediaStore(record.still, "$baseName.$extension", mime)
                } else {
                    val file = writeExportToFolder(record.still, "$baseName.$extension", mime)
                    stillFolder = file.parentFile?.absolutePath ?: stillFolder
                    if (exported == 0) folder = stillFolder
                }
                exported += 1
            } catch (error: OutOfMemoryError) {
                // One oversized image must not abort the rest of the batch.
                lastFailure = error
                Log.e(TAG, "exported image too large: ${record.still}", error)
                return@forEachIndexed
            } catch (error: Exception) {
                lastFailure = error
                Log.w(TAG, "could not export ${record.still}", error)
                return@forEachIndexed
            }

            if (record.videoUri.isEmpty()) return@forEachIndexed
            try {
                if (useMediaStore) {
                    writeExportVideoViaMediaStore(record.videoUri, "$baseName.mp4")
                } else {
                    // Next to the still, even when it landed in the fallback
                    // folder rather than in public Pictures.
                    writeExportVideoToFolder(
                        record.videoUri,
                        uniqueExportFile(File(stillFolder), "$baseName.mp4")
                    )
                }
                videos += 1
            } catch (error: Exception) {
                Log.w(TAG, "could not export the live clip ${record.videoUri}", error)
            }
        }

        if (exported == 0) {
            val detail = lastFailure?.let { error ->
                val message = error.message?.trim().orEmpty()
                if (message.isEmpty()) error.javaClass.simpleName else message
            } ?: "没有可写入的图片"
            throw IOException(detail, lastFailure)
        }
        Log.i(
            TAG,
            "exportWallpapers: wrote $exported/${distinct.size} still(s) and " +
                "$videos clip(s) to $folder"
        )
        return ExportOutcome(exported, videos, folder)
    }

    /** The first non-empty string of [keys] in a JSON record, or "". */
    private fun firstExportText(entry: JSONObject, keys: Array<String>): String {
        for (key in keys) {
            val value = exportText(entry, key)
            if (value.isNotEmpty()) return value
        }
        return ""
    }

    /** A string field of a JSON record; anything else is "". */
    private fun exportText(entry: JSONObject, key: String): String {
        return try {
            val value = entry.opt(key)
            if (value is String) value.trim() else ""
        } catch (error: Exception) {
            ""
        }
    }

    /** The first non-empty string of [keys] in a bridge record, or "". */
    private fun firstExportText(entry: ReadableMap, keys: Array<String>): String {
        for (key in keys) {
            val value = exportText(entry, key)
            if (value.isNotEmpty()) return value
        }
        return ""
    }

    /** A string field of a bridge record; anything else is "". */
    private fun exportText(entry: ReadableMap, key: String): String {
        return try {
            if (entry.hasKey(key) && entry.getType(key) == ReadableType.String) {
                entry.getString(key)?.trim().orEmpty()
            } else {
                ""
            }
        } catch (error: Exception) {
            ""
        }
    }


    /**
     * Every wallpaper id the persisted rules know, mapped to its uri.
     *
     * `syncRules` stores each rule's `ids` array and its `uris` object, so this
     * is the one id → source index a native build can read without JS running.
     * A broken payload is skipped; an unreadable store resolves an empty map.
     */
    private fun knownWallpaperSources(): Map<String, String> {
        val sources = LinkedHashMap<String, String>()
        try {
            RuleScheduler.readConfigs(context).values.forEach { config ->
                val ids = config.optJSONArray("ids") ?: return@forEach
                val uris = config.optJSONObject("uris")
                for (index in 0 until ids.length()) {
                    val id = ids.optString(index, "").trim()
                    if (id.isEmpty()) continue
                    val uri = uris?.optString(id, "").orEmpty().trim()
                    if (uri.isNotEmpty()) sources[id] = uri
                }
            }
        } catch (error: Exception) {
            Log.w(TAG, "could not read the rule image index for the export", error)
        }
        return sources
    }

    /** An id from the rule index, or a value that already is a readable source. */
    private fun resolveWallpaperSource(token: String, known: Map<String, String>): String? {
        known[token]?.let { mapped -> return mapped }
        if (looksLikeWallpaperSource(token)) return token
        Log.w(TAG, "exportWallpapers: unknown wallpaper id '$token'")
        return null
    }

    /** Whether [value] can be handed to one of the [loadBitmap] branches as is. */
    private fun looksLikeWallpaperSource(value: String): Boolean {
        return when {
            value.contains("://") -> true
            value.startsWith("asset:") -> true
            value.startsWith("assets/") -> true
            value.startsWith(ASSET_PATH_PREFIX) -> true
            value.startsWith("data:") -> true
            File(value).isFile -> true
            // a release build resolves a bundled image to its drawable name
            else -> resourceNames(value).any { name ->
                name.isNotEmpty() &&
                    context.resources.getIdentifier(name, "drawable", context.packageName) != 0
            }
        }
    }

    /** The api-29+ copy: one MediaStore image entry in `Pictures/WallFlow`. */
    @RequiresApi(Build.VERSION_CODES.Q)
    private fun writeExportViaMediaStore(source: String, displayName: String, mime: String) {
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, displayName)
            put(MediaStore.MediaColumns.MIME_TYPE, mime)
            put(MediaStore.MediaColumns.RELATIVE_PATH, EXPORT_RELATIVE_PATH)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }

        val collection = MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        val uri = resolver.insert(collection, values)
            ?: throw IOException("MediaStore 没有分配图片条目")
        try {
            resolver.openOutputStream(uri)?.use { output -> copyImageInto(source, mime, output) }
                ?: throw IOException("MediaStore 没有返回写入流")
            // Only now does the gallery see a complete file.
            val published = resolver.update(
                uri,
                ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) },
                null,
                null
            )
            if (published <= 0) throw IOException("MediaStore 没有发布导出的图片")
        } catch (error: Throwable) {
            // Never leave a pending / half-written entry in the gallery.
            runCatching { resolver.delete(uri, null, null) }
            throw error
        }
    }

    /**
     * The api-29+ clip copy: one `MediaStore.Video` entry with the still's
     * basename and a `.mp4` name, in the same `Pictures/WallFlow` folder.
     */
    @RequiresApi(Build.VERSION_CODES.Q)
    private fun writeExportVideoViaMediaStore(source: String, displayName: String) {
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, displayName)
            put(MediaStore.MediaColumns.MIME_TYPE, EXPORT_VIDEO_MIME)
            put(MediaStore.MediaColumns.RELATIVE_PATH, EXPORT_RELATIVE_PATH)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }

        val collection = MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        val uri = resolver.insert(collection, values)
            ?: throw IOException("MediaStore 没有分配视频条目")
        try {
            resolver.openOutputStream(uri)?.use { output -> copyVideoInto(source, output) }
                ?: throw IOException("MediaStore 没有返回视频写入流")
            val published = resolver.update(
                uri,
                ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) },
                null,
                null
            )
            if (published <= 0) throw IOException("MediaStore 没有发布导出的视频")
        } catch (error: Throwable) {
            // Never leave a pending / half-written clip in the gallery.
            runCatching { resolver.delete(uri, null, null) }
            throw error
        }
    }

    /**
     * The legacy (< API 29) clip copy: a real `.mp4` file next to its still.
     * A truncated clip is deleted so the gallery never indexes half a video.
     */
    private fun writeExportVideoToFolder(source: String, target: File) {
        try {
            FileOutputStream(target).use { output -> copyVideoInto(source, output) }
        } catch (error: Throwable) {
            target.delete()
            throw error
        }
        MediaScannerConnection.scanFile(
            context,
            arrayOf(target.absolutePath),
            arrayOf(EXPORT_VIDEO_MIME),
            null
        )
    }

    /**
     * Streams the live clip into [output] byte for byte — the clip is already a
     * real video file (app storage, a provider grant or a remote url), so there
     * is nothing to decode or re-encode.
     */
    private fun copyVideoInto(source: String, output: OutputStream) {
        val stream = openVideoStream(source)
            ?: throw IOException("无法读取视频：${source.take(120)}")
        stream.use { input ->
            val buffer = ByteArray(EXPORT_BUFFER)
            var total = 0L
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                if (read == 0) continue
                output.write(buffer, 0, read)
                total += read
            }
            if (total <= 0L) throw IOException("视频文件为空：${source.take(120)}")
        }
    }

    /** An input stream for the clip shapes the store / picker can hand over. */
    private fun openVideoStream(source: String): InputStream? = try {
        when {
            source.startsWith("content://") || source.startsWith("android.resource://") ->
                context.contentResolver.openInputStream(Uri.parse(source))
            source.startsWith("file://") -> {
                val path = Uri.parse(source).path
                if (path.isNullOrEmpty()) null
                else File(path).takeIf { it.isFile }?.let { file -> FileInputStream(file) }
            }
            source.startsWith("http://") || source.startsWith("https://") -> {
                val connection = URL(source).openConnection()
                connection.connectTimeout = NETWORK_TIMEOUT_MS
                connection.readTimeout = NETWORK_TIMEOUT_MS
                if (connection is HttpURLConnection) {
                    connection.instanceFollowRedirects = true
                    connection.requestMethod = "GET"
                }
                connection.inputStream
            }
            else -> File(source).takeIf { it.isFile }?.let { file -> FileInputStream(file) }
        }
    } catch (error: Exception) {
        Log.w(TAG, "could not open the live clip for export: $source", error)
        null
    }

    /**
     * The legacy (< API 29) copy: a real file in public `Pictures/WallFlow`,
     * with the app's external Pictures folder as the fallback when the legacy
     * storage grant is missing. Returns the file that was written.
     */
    @Suppress("DEPRECATION")
    private fun writeExportToFolder(source: String, displayName: String, mime: String): File {
        val directories = listOfNotNull(
            publicPicturesFolder(),
            context.getExternalFilesDir(Environment.DIRECTORY_PICTURES)?.let { root ->
                File(root, EXPORT_FOLDER_NAME)
            }
        )

        var lastFailure: Exception? = null
        for (directory in directories) {
            try {
                if (!directory.isDirectory && !directory.mkdirs()) continue
                val file = uniqueExportFile(directory, displayName)
                try {
                    FileOutputStream(file).use { output -> copyImageInto(source, mime, output) }
                } catch (error: Throwable) {
                    // A truncated image is worse than no image.
                    file.delete()
                    throw error
                }
                // Make it visible to the gallery / file managers immediately.
                MediaScannerConnection.scanFile(
                    context,
                    arrayOf(file.absolutePath),
                    arrayOf(mime),
                    null
                )
                return file
            } catch (error: Exception) {
                lastFailure = error
            }
        }

        throw IOException("没有可写的图片目录", lastFailure)
    }

    /** Public `Pictures/WallFlow`, created on demand. */
    @Suppress("DEPRECATION")
    private fun publicPicturesFolder(): File =
        File(
            Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES),
            EXPORT_FOLDER_NAME
        )

    /** `name.jpg` → `name-1.jpg` when the folder already holds that name. */
    private fun uniqueExportFile(directory: File, displayName: String): File {
        val base = displayName.substringBeforeLast('.', displayName)
        val extension = displayName.substringAfterLast('.', "")
        var candidate = File(directory, displayName)
        var suffix = 1
        while (candidate.exists()) {
            val numbered = if (extension.isEmpty()) {
                "$base-$suffix"
            } else {
                "$base-$suffix.$extension"
            }
            candidate = File(directory, numbered)
            suffix += 1
        }
        return candidate
    }

    /**
     * Writes one image: a stream copy when the source is a real image file /
     * provider entry, otherwise a decode-and-re-encode (drawable, asset, Metro
     * url, inline data).
     */
    private fun copyImageInto(source: String, mime: String, output: OutputStream) {
        if (canStreamCopyImage(source)) {
            val stream = openImageStream(source)
            if (stream != null) {
                stream.use { input -> input.copyTo(output, EXPORT_BUFFER) }
                return
            }
        }

        val bitmap = loadBitmap(source)
        try {
            val scaled = scaleDown(bitmap, MAX_EXPORT_DIMENSION)
            try {
                val format = imageCompressFormat(mime)
                val quality = if (format == Bitmap.CompressFormat.PNG) 100 else EXPORT_QUALITY
                if (!scaled.compress(format, quality, output)) {
                    throw IOException("无法编码导出的壁纸")
                }
            } finally {
                if (scaled !== bitmap && !scaled.isRecycled) scaled.recycle()
            }
        } finally {
            if (!bitmap.isRecycled) bitmap.recycle()
        }
    }

    /** Whether the source bytes can be copied without decoding / re-encoding. */
    private fun canStreamCopyImage(source: String): Boolean {
        if (source.startsWith("content://") || source.startsWith("android.resource://")) {
            val declared = try {
                context.contentResolver.getType(Uri.parse(source))
            } catch (error: Exception) {
                null
            }
            return isConcreteImageMime(declared)
        }
        val extension = source
            .substringBefore('?')
            .substringBefore('#')
            .substringAfterLast('.', "")
            .lowercase(Locale.US)
        return extension in RAW_COPY_IMAGE_EXTENSIONS
    }

    /** An input stream for the sources whose bytes are already a real image. */
    private fun openImageStream(source: String): InputStream? = try {
        when {
            source.startsWith("content://") || source.startsWith("android.resource://") ->
                context.contentResolver.openInputStream(Uri.parse(source))
            source.startsWith("file://") -> {
                val path = Uri.parse(source).path
                if (path.isNullOrEmpty()) null
                else File(path).takeIf { it.isFile }?.let { file -> FileInputStream(file) }
            }
            source.startsWith("http://") || source.startsWith("https://") ||
                source.startsWith("data:") || source.startsWith("asset:") ||
                source.startsWith("assets/") || source.startsWith(ASSET_PATH_PREFIX) -> null
            else -> File(source).takeIf { it.isFile }?.let { file -> FileInputStream(file) }
        }
    } catch (error: Exception) {
        Log.w(TAG, "could not open the wallpaper for export: $source", error)
        null
    }

    /** The image mime type a source is written as. */
    private fun imageMimeOf(source: String): String {
        if (source.startsWith("content://") || source.startsWith("android.resource://")) {
            val declared = try {
                context.contentResolver.getType(Uri.parse(source))
            } catch (error: Exception) {
                null
            }
            if (declared != null && isConcreteImageMime(declared)) return declared
        }
        val extension = source
            .substringBefore('?')
            .substringBefore('#')
            .substringAfterLast('.', "")
            .lowercase(Locale.US)
        return when (extension) {
            "png" -> "image/png"
            "webp" -> "image/webp"
            "gif" -> "image/gif"
            "bmp" -> "image/bmp"
            "heic", "heif" -> "image/heic"
            "avif" -> "image/avif"
            else -> "image/jpeg"
        }
    }

    /**
     * Whether [mime] is a real image type. A provider that only reports the
     * generic image type (`image` slash star) is treated as unknown, so the
     * source is decoded and re-encoded instead of being written with a useless
     * mime type.
     */
    private fun isConcreteImageMime(mime: String?): Boolean =
        mime != null && mime.startsWith("image/") && mime != "image/*"

    /** The compression to use when a source has to be decoded and re-encoded. */
    private fun imageCompressFormat(mime: String): Bitmap.CompressFormat = when (mime) {
        "image/png" -> Bitmap.CompressFormat.PNG
        "image/webp" -> Bitmap.CompressFormat.WEBP
        else -> Bitmap.CompressFormat.JPEG
    }

    /** `image/png` → `png`, defaulting to `jpg` for the JPEG path. */
    private fun extensionForImageMime(mime: String): String = when (mime) {
        "image/png" -> "png"
        "image/webp" -> "webp"
        "image/gif" -> "gif"
        "image/bmp" -> "bmp"
        "image/heic", "image/heif" -> "heic"
        "image/avif" -> "avif"
        else -> "jpg"
    }

    /**
     * Decodes [source] from every URI shape React Native can hand us for a
     * wallpaper:
     *
     *  - `content://` — the photo picker and document providers
     *  - `file://` — imported files, plus `file:///android_asset/...` for an
     *    asset stored inside the APK
     *  - `asset:/...` / `asset://...` — bundled assets
     *  - `http(s)://...` — Metro serves `require()`d images from its dev server
     *  - `data:` / raw base64 — the WebView-era payload
     *  - a plain path or drawable resource name — how release builds resolve
     *    `Image.resolveAssetSource` for bundled wallpapers
     *
     * Every branch wraps its own failure in a [WallpaperSourceException] that
     * names the scheme, so the promise rejection carries the real reason.
     */
    private fun loadBitmap(source: String): Bitmap {
        return when {
            source.startsWith("content://") -> loadFromContent(source, "content://")
            source.startsWith("android.resource://") ->
                loadFromContent(source, "android.resource://")
            source.startsWith("file://") -> loadFromFile(source)
            source.startsWith("asset:") || source.startsWith("assets://") ->
                loadFromAsset(source, "asset:/")
            source.startsWith("assets/") -> loadFromAsset(source, "assets:/")
            source.startsWith("http://") || source.startsWith("https://") ->
                loadFromNetwork(source)
            source.startsWith("data:") -> loadFromData(source)
            source.startsWith(ASSET_PATH_PREFIX) -> loadFromAsset(source, "file:///android_asset")
            else -> loadFromPathOrResource(source)
        }
    }

    /**
     * Runs [block], converting any failure into a [WallpaperSourceException]
     * naming [scheme]. A failure that already carries a scheme is kept as is.
     */
    private inline fun <T> loading(scheme: String, block: () -> T): T {
        try {
            return block()
        } catch (error: WallpaperSourceException) {
            throw error
        } catch (error: Exception) {
            throw WallpaperSourceException(scheme, describe(error), error)
        }
    }

    /** `content://` via the content resolver (picker, downloads, providers). */
    private fun loadFromContent(source: String, scheme: String): Bitmap = loading(scheme) {
        val uri = Uri.parse(source)
        val stream = context.contentResolver.openInputStream(uri)
            ?: throw IOException("ContentResolver 没有返回数据流，URI 可能已失效")
        stream.use { decodeStream(it, scheme) }
    }

    /**
     * `file://` via a real file stream, except `/android_asset/...`, which is
     * an entry inside the APK and has to be opened through AssetManager.
     */
    private fun loadFromFile(source: String): Bitmap = loading("file://") {
        val path = Uri.parse(source).path
        if (path.isNullOrEmpty()) throw IOException("URI 没有文件路径")

        if (path.startsWith(ASSET_PATH_PREFIX)) {
            loadFromAsset(path.removePrefix(ASSET_PATH_PREFIX), "file:///android_asset")
        } else {
            val file = File(path)
            if (!file.isFile) throw IOException("文件不存在：$path")
            FileInputStream(file).use { decodeStream(it, "file://") }
        }
    }

    /** `asset:/...` (also `asset://` and plain `assets/...`) via AssetManager. */
    private fun loadFromAsset(source: String, scheme: String): Bitmap = loading(scheme) {
        val path = normalizeAssetPath(source)
        if (path.isEmpty()) throw IOException("资源路径为空")

        // `assets/wallpapers/wp00.jpg` and `wallpapers/wp00.jpg` are both
        // plausible spellings depending on how the uri was built.
        val candidates = linkedSetOf(path)
        if (path.startsWith("assets/")) candidates.add(path.removePrefix("assets/"))

        var lastFailure: Exception? = null
        for (candidate in candidates) {
            val stream = try {
                context.assets.open(candidate)
            } catch (error: Exception) {
                // A missing spelling is expected; try the next candidate.
                lastFailure = error
                continue
            }
            // A candidate that opens but does not decode is a real failure, not
            // an alternative-spelling problem, so let it carry its scheme out.
            stream.use { return@loading decodeStream(it, scheme) }
        }

        // Bundled React Native images live in `res/drawable-*` and are only
        // reachable by resource name, not through the assets tree.
        for (name in resourceNames(path)) {
            val identifier = context.resources.getIdentifier(name, "drawable", context.packageName)
            if (identifier == 0) continue
            val bitmap = BitmapFactory.decodeResource(context.resources, identifier)
            if (bitmap != null) return@loading bitmap
        }

        val detail = lastFailure?.let { describe(it) } ?: "没有匹配的 assets 条目"
        throw IOException("assets 中找不到 ${path.take(120)}（$detail）")
    }

    /**
     * `http(s)://` — a dev build serves bundled assets from Metro, so download
     * them the same way a remote wallpaper would be downloaded. Timeouts keep
     * an unreachable dev server from hanging the bridge.
     */
    private fun loadFromNetwork(source: String): Bitmap = loading("http(s)://") {
        val connection = URL(source).openConnection()
        connection.connectTimeout = NETWORK_TIMEOUT_MS
        connection.readTimeout = NETWORK_TIMEOUT_MS
        if (connection is HttpURLConnection) {
            connection.instanceFollowRedirects = true
            connection.requestMethod = "GET"
        }
        try {
            connection.inputStream.use { decodeStream(it, "http(s)://") }
        } finally {
            (connection as? HttpURLConnection)?.disconnect()
        }
    }

    /** Inline `data:` payloads, still used by the WebView-era bridge. */
    private fun loadFromData(source: String): Bitmap = loading("data:") {
        val separator = source.indexOf(',')
        if (separator < 0 || separator == source.length - 1) {
            throw IOException("data URI 没有有效负载")
        }
        val payload = source.substring(separator + 1).trim()
        val bytes = Base64.decode(payload, Base64.DEFAULT)
        if (bytes.isEmpty()) throw IOException("data URI 的有效负载为空")
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
            ?: throw WallpaperSourceException("data:", "数据不是受支持的图片格式")
    }

    /**
     * A plain file path, a drawable resource identifier (what
     * `Image.resolveAssetSource` returns for a bundled image in a release
     * build), or raw base64 from the WebView app.
     */
    private fun loadFromPathOrResource(source: String): Bitmap = loading("no scheme") {
        val file = File(source)
        if (file.isFile) {
            return@loading FileInputStream(file).use { decodeStream(it, "file://") }
        }

        for (name in resourceNames(source)) {
            val identifier = context.resources.getIdentifier(name, "drawable", context.packageName)
            if (identifier == 0) continue
            val bitmap = BitmapFactory.decodeResource(context.resources, identifier)
            if (bitmap != null) return@loading bitmap
        }

        // Last resort: the WebView host used to send the image as raw base64.
        try {
            val bytes = Base64.decode(source, Base64.DEFAULT)
            if (bytes.isNotEmpty()) {
                val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                if (bitmap != null) return@loading bitmap
            }
        } catch (error: IllegalArgumentException) {
            // Not base64 either; report the resource lookup failure below.
        }

        throw WallpaperSourceException(
            "no scheme",
            "既不是存在的文件，也不是可用的 drawable 资源或 base64 图片：${source.take(120)}"
        )
    }

    /** Decodes [stream], turning "not an image" into a scheme-aware error. */
    private fun decodeStream(stream: InputStream, scheme: String): Bitmap =
        BitmapFactory.decodeStream(stream)
            ?: throw WallpaperSourceException(scheme, "数据流不是受支持的图片格式")

    /** Strips every prefix/query an asset URI can carry and returns the path. */
    private fun normalizeAssetPath(source: String): String {
        var path = source.trim()
        path = when {
            path.startsWith("asset://") -> path.removePrefix("asset://")
            path.startsWith("asset:/") -> path.removePrefix("asset:/")
            path.startsWith("asset:") -> path.removePrefix("asset:")
            path.startsWith("assets://") -> path.removePrefix("assets://")
            path.startsWith(ASSET_PATH_PREFIX) -> path.removePrefix(ASSET_PATH_PREFIX)
            else -> path
        }
        path = path.substringBefore('?').substringBefore('#').trimStart('/')
        if (path.startsWith("android_asset/")) path = path.removePrefix("android_asset/")
        return path
    }

    /**
     * Drawable names a React Native asset could have been bundled under:
     * `assets/wallpapers/wp00.jpg` -> `assets_wallpapers_wp00`, plus the plain
     * `wp00` / `assets_wallpapers_wp00` forms.
     */
    private fun resourceNames(source: String): List<String> {
        val clean = source.substringBefore('?').substringBefore('#').trim('/', ' ')
        if (clean.isEmpty()) return emptyList()

        val withoutExtension = clean.replace(Regex("\\.[^/]+$"), "")
        val names = linkedSetOf(
            resourceName(withoutExtension),
            resourceName(withoutExtension.substringAfterLast('/'))
        )
        names.remove("")
        return names.toList()
    }

    private fun resourceName(value: String): String =
        value.lowercase()
            .replace('/', '_')
            .replace(Regex("[^a-z0-9_]"), "")

    /** The exception's message, or at least its type when it has none. */
    private fun describe(error: Throwable): String {
        val detail = error.message?.trim().orEmpty()
        return if (detail.isEmpty()) error.javaClass.simpleName else detail
    }

    /**
     * Settles a promise that is answered from a background thread.
     *
     * A reload can destroy the bridge while a copy / frame extraction is still
     * running; a late answer is then not an error, just an answer nobody is
     * waiting for any more, so it must not throw out of the worker thread.
     */
    private fun settle(block: () -> Unit) {
        try {
            block()
        } catch (error: Throwable) {
            Log.w(TAG, "could not settle a live-wallpaper promise", error)
        }
    }

    /**
     * Wraps a whole `@ReactMethod` body.
     *
     * Every bridge method must return normally: an exception that escapes a
     * ReactMethod is a native crash (`FATAL EXCEPTION` on the bridge thread),
     * not a JavaScript rejection. The body is expected to settle [promise]
     * itself; if it throws before doing so (a bad argument, a dead Activity, an
     * OOM), this rejects with `E_NATIVE` and records the breadcrumb so the
     * self-check screen can show it.
     */
    private inline fun guardedReactMethod(name: String, promise: Promise, block: () -> Unit) {
        try {
            block()
        } catch (error: Throwable) {
            Log.e(TAG, "$name failed", error)
            WallflowCrashLog.record(context, error, "WallpaperModule.$name")
            try {
                promise.reject("E_NATIVE", "$name 失败：${describe(error)}", error)
            } catch (settleError: Throwable) {
                // The bridge is already gone: nothing left to answer.
                Log.w(TAG, "$name: could not reject the promise", settleError)
            }
        }
    }

    /**
     * A wallpaper source this module could not read. [scheme] is part of the
     * message so the JS toast can name what failed (`content://`, `file://`,
     * `asset:/`, `http(s)://`, ...).
     */
    private class WallpaperSourceException(
        val scheme: String,
        detail: String,
        cause: Throwable? = null
    ) : IOException("无法读取壁纸（$scheme）：$detail", cause)

    /**
     * The stored live-wallpaper pair plus the verdict of [liveWallpaperState].
     *
     * [selected] is "the system shows this app's live wallpaper right now";
     * `needsPick` (its inverse) is the flag the JS answer carries, and `ok` is
     * always true here — the map is only built after the pair was committed.
     * [clip] / [still] / [poster] are kept for logging and for a caller that
     * wants to know what was written; [detectedBy] names the evidence
     * (`wallpaper-info` or `engine-bound`), because the two have different blind
     * spots.
     */
    private data class LiveWallpaperState(
        val selected: Boolean,
        val clip: String,
        val still: String,
        val poster: String,
        val component: String,
        val detectedBy: String
    ) {
        /**
         * The small answer [setLiveWallpaper] resolves: `{ ok, needsPick,
         * status }`.
         *
         * `status` is the legacy spelling — `"selected"` or
         * `"needs_user_pick"` — because the preview's `needsUserPick()` helper
         * (and any older JS) branches on it. `ok` and `needsPick` are the
         * documented pair; nothing here ever reports a stored wallpaper as a
         * failure.
         */
        fun toMap(): WritableMap = Arguments.createMap().apply {
            putBoolean("ok", true)
            putBoolean("needsPick", !selected)
            putString("status", if (selected) "selected" else NEEDS_USER_PICK)
        }
    }

    /**
     * `object-fit: cover`, then the preview's transform: the photo is scaled
     * about the frame centre and translated by the remembered offset — the same
     * order as the WebView's `translate3d(x, y, 0) scale(s)`.
     *
     * The output is exactly `width × height` — the full display size returned by
     * [exactWallpaperSize], with no margin added — so a launcher never has to
     * pad or re-crop the image it receives.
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
        // the preview never goes below 1× — keep the photo covering the screen
        val safeScale = if (scale.isFinite()) max(1.0, scale).toFloat() else 1f
        val dx = if (offsetX.isFinite()) offsetX.toFloat() else 0f
        val dy = if (offsetY.isFinite()) offsetY.toFloat() else 0f

        val output = Bitmap.createBitmap(screenWidth, screenHeight, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(output)
        // clip to the screen: a scaled / shifted photo must never paint outside
        canvas.clipRect(0f, 0f, screenWidth.toFloat(), screenHeight.toFloat())

        // centre-cover — grow the photo until both axes fill the screen
        val cover = max(
            screenWidth.toFloat() / source.width,
            screenHeight.toFloat() / source.height
        )
        val drawnWidth = source.width * cover
        val drawnHeight = source.height * cover

        canvas.save()
        // scale about the frame centre, then translate by the saved offset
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

    companion object {
        private const val TAG = "WallflowWallpaper"

        /**
         * Log tag of the background rule engine (`RuleRunner`). `syncRules` writes
         * on it so `adb logcat -s WallflowRule` shows the JS push, the arming and
         * the immediate parallax apply side by side.
         */
        private const val RULE_TAG = "WallflowRule"

        /**
         * The React Native device event emitted after the **background** engine
         * wrote a wallpaper (a rule fired by an alarm, a screen broadcast or the
         * service tick, i.e. without JS calling `setWallpaper`).
         *
         * The name is a contract with `src/native/wallpaper.ts`
         * (`WALLPAPER_APPLIED_EVENT` / `subscribeApplied`); the payload is
         * `{ ruleId: String, imageId: String, target: "lock"|"home"|"both",
         * at: Double }` with `at` in epoch milliseconds.
         */
        const val EVENT_WALLPAPER_APPLIED = "WallflowWallpaperApplied"

        /**
         * The React Native device event emitted when the live-wallpaper picker
         * returns, i.e. the callback JS turns into 已启用.
         *
         * Payload: `{ selected: Boolean, needsPick: Boolean, status:
         * "selected" | "needs_user_pick", component: String, at: Double }`.
         * `selected` is the fresh [WallpaperManager.getWallpaperInfo] verdict,
         * so a cancelled pick reports `false` instead of leaving the UI
         * guessing. One event is emitted per [openLiveWallpaperPicker] call —
         * from `onActivityResult` or `onResume`, whichever fires first — and it
         * is best-effort: with no JS runtime the selection is simply persisted
         * for the next [setLiveWallpaper] / [isLiveWallpaperSelected].
         */
        const val EVENT_LIVE_WALLPAPER_SELECTED = "WallflowLiveWallpaperSelected"

        /**
         * The live bridge, or null when no React Native runtime is running.
         *
         * The rule engine is deliberately alive without the UI (a manifest
         * broadcast or the keeper service can start the process), so this is a
         * nullable holder rather than a constructor dependency: [WallpaperModule]
         * installs it in `init` and clears it in `invalidate`, and
         * [emitApplied] does nothing when it is null.
         */
        @Volatile
        private var reactContext: ReactApplicationContext? = null

        /** Publish the bridge for the rule engine's event push. */
        fun setReactContext(context: ReactApplicationContext?) {
            reactContext = context
        }

        /**
         * Drop [context] again on reload, unless a newer module instance already
         * installed its own context (the same identity guard the screen executor
         * uses).
         */
        fun clearReactContext(context: ReactApplicationContext?) {
            if (reactContext === context) reactContext = null
        }

        /**
         * Push one `WallflowWallpaperApplied` event to JS after a successful
         * `setBitmap` and return whether a running runtime received it.
         *
         * Never throws: a process without a bridge (the common background case)
         * is not an error, and a runtime that is being torn down mid-emit must
         * not turn a successful wallpaper write into a failed attempt.
         */
        fun emitApplied(ruleId: String, imageId: String, target: String, at: Long): Boolean {
            val context = reactContext ?: return false
            return try {
                // A null / stale runtime would throw inside getJSModule; check
                // first and keep the whole emit best-effort anyway.
                if (!context.hasActiveReactInstance()) return false
                val payload = Arguments.createMap().apply {
                    putString("ruleId", ruleId)
                    putString("imageId", imageId)
                    putString("target", wallpaperTargetName(target))
                    putDouble("at", at.toDouble())
                }
                val emitter = context
                    .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                emitter?.emit(EVENT_WALLPAPER_APPLIED, payload)
                emitter != null
            } catch (error: Throwable) {
                Log.w(TAG, "could not emit $EVENT_WALLPAPER_APPLIED", error)
                false
            }
        }

        private const val ASSET_PATH_PREFIX = "/android_asset/"
        private const val NETWORK_TIMEOUT_MS = 15_000
        /** The MIME type of a legacy JSON backup and the document picker for it. */
        private const val BACKUP_MIME = "application/json"
        /** The MIME type of the ZIP container every current export produces. */
        private const val BACKUP_ZIP_MIME = "application/zip"
        /** The one JSON document at the root of a backup ZIP. */
        private const val BACKUP_JSON_ENTRY = "backup.json"
        /** Folder under Downloads that holds exported ZIP backups. */
        private const val BACKUP_FOLDER_NAME = "WallFlow"
        /** Legacy images found in `imagesDir` are stored under this ZIP folder. */
        private const val BACKUP_IMAGES_ENTRY = "images"
        /** Folder of the referenced images / clips in a media-aware backup ZIP. */
        private const val BACKUP_MEDIA_ENTRY = "media"
        /** App-private folder restored media is copied into (`files/backup-media`). */
        private const val BACKUP_MEDIA_DIRECTORY = "backup-media"
        /** Request code for the backup picker; any value private to this module. */
        private const val REQUEST_OPEN_BACKUP = 4701
        /** Request code for the ZIP backup picker. */
        private const val REQUEST_OPEN_BACKUP_ZIP = 4703
        /** Request code for the live-wallpaper picker. */
        private const val REQUEST_LIVE_WALLPAPER = 4702
        /**
         * Refuse a backup whose JSON document inflates past 32MB: that is the
         * zip-bomb guard for an archive picked from anywhere on the device.
         */
        private const val BACKUP_MAX_UNCOMPRESSED_BYTES = 32L * 1024 * 1024
        /** Refuse a picked archive larger than 2GB before it is ever opened. */
        private const val BACKUP_MAX_ARCHIVE_BYTES = 2L * 1024 * 1024 * 1024
        /** At most this many entries are inspected in a picked ZIP. */
        private const val BACKUP_MAX_ENTRIES = 4096
        /** At most this many images are added to an exported ZIP (legacy path). */
        private const val BACKUP_MAX_IMAGES = 500
        /** At most this many image bytes are added to an exported ZIP (legacy path). */
        private const val BACKUP_MAX_IMAGE_BYTES = 512L * 1024 * 1024
        /** At most this many referenced stills / clips are added to a backup ZIP. */
        private const val BACKUP_MAX_MEDIA = 2000
        /** At most this many bytes of referenced media are added to / extracted from a ZIP. */
        private const val BACKUP_MAX_MEDIA_BYTES = 2L * 1024 * 1024 * 1024
        /** Refuse a single extracted media entry beyond this size. */
        private const val BACKUP_MAX_MEDIA_FILE_BYTES = 1L * 1024 * 1024 * 1024
        /** Stream buffer for ZIP entries, image copies and the picked document. */
        private const val BACKUP_ZIP_BUFFER = 64 * 1024
        /** Every ZIP starts with `PK`; a JSON document never does. */
        private const val ZIP_MAGIC_FIRST: Byte = 0x50
        private const val ZIP_MAGIC_SECOND: Byte = 0x4B
        /**
         * How long a live-wallpaper pick must have been open before the app
         * resuming counts as "the user came back". Below it, the resume is the
         * `FLAG_ACTIVITY_NEW_TASK` start itself (or a launcher handing control
         * back early) and the check is re-run once the window has passed.
         */
        private const val LIVE_PICK_MIN_ELAPSED_MS = 700L
        /** The most lines `getRuleLog` returns: the whole `RuleRunner` ring buffer. */
        private const val RULE_LOG_LIMIT = 160
        private const val MINUTE_MS = 60_000L
        /** The soonest a test alarm may be armed: effectively "now". */
        private const val MIN_TEST_DELAY_MS = 1_000L
        /** The furthest a test alarm may be pushed out; a test, not a schedule. */
        private const val MAX_TEST_DELAY_MS = 60 * 60_000L
        /** App-private folder holding a copied live clip and its poster frame. */
        private const val LIVE_DIRECTORY = "live"
        /** Prefix identifying the copied clip, so pruning never touches the poster. */
        private const val CLIP_PREFIX = "clip-"
        private const val LIVE_POSTER_NAME = "poster.jpg"
        /**
         * The still the live wallpaper falls back to when the clip cannot be
         * played. Re-encoded into app storage for the same reason as the clip:
         * the provider grant behind a picked photo does not survive a reboot.
         */
        private const val LIVE_STILL_NAME = "still.jpg"
        /** Poster JPEG quality: it is a fallback frame, not a deliverable photo. */
        private const val POSTER_QUALITY = 88
        /** The poster's longest side; the service downsamples it again on decode. */
        private const val MAX_POSTER_WIDTH = 1080
        /** Still JPEG quality: this one *is* the wallpaper the user looks at. */
        private const val STILL_QUALITY = 90
        /** The still's longest side; a phone wallpaper never needs more. */
        private const val MAX_STILL_WIDTH = 1440
        /** App-private folder holding the re-encoded 光栅 (parallax) layers. */
        private const val PARALLAX_DIRECTORY = "parallax"
        /** Prefix of each stored layer file: `layer-0.jpg` … `layer-5.jpg`. */
        private const val PARALLAX_LAYER_PREFIX = "layer-"
        /** Longest side of a stored layer; the engine downsamples it again. */
        private const val PARALLAX_MAX_DIMENSION = 2400
        /** JPEG quality of a stored layer: this *is* the wallpaper the user sees. */
        private const val PARALLAX_QUALITY = 92
        /**
         * Status code of [setLiveWallpaper] when the pair is stored but the
         * system has not selected the wallpaper: JS answers it by opening
         * [openLiveWallpaperPicker] and retrying, not by reporting a failure.
         * It travels in the resolved map's `status` field (and `needsPick` is
         * true), never as a rejected promise.
         */
        private const val NEEDS_USER_PICK = "needs_user_pick"
        /** A source with one of these extensions is a clip, not a still. */
        private val VIDEO_EXTENSIONS = listOf(
            ".mp4", ".m4v", ".mov", ".3gp", ".3g2", ".webm", ".mkv", ".avi"
        )
        /** Stream buffer for copying a picked clip into app storage. */
        private const val CLIP_COPY_BUFFER = 64 * 1024

        // ------------------------------------------------- exported wallpapers

        /** The gallery album every wallpaper export lands in. */
        private const val EXPORT_FOLDER_NAME = "WallFlow"
        /**
         * The MediaStore relative path of [EXPORT_FOLDER_NAME]. Public
         * `Pictures/WallFlow`, so it shows up next to the user's own photos.
         */
        private val EXPORT_RELATIVE_PATH =
            "${Environment.DIRECTORY_PICTURES}/$EXPORT_FOLDER_NAME"
        /** Every exported file starts with this, so a batch is easy to find. */
        private const val EXPORT_PREFIX = "WallFlow-"
        /** JPEG quality for a source that has to be decoded and re-encoded. */
        private const val EXPORT_QUALITY = 94
        /** The longest side a re-encoded export may keep; enough for any phone. */
        private const val MAX_EXPORT_DIMENSION = 4096
        /** Stream buffer for copying image bytes into the destination. */
        private const val EXPORT_BUFFER = 64 * 1024
        /**
         * Extensions whose bytes are already a real image and can be copied
         * without a decode. Anything else is decoded and re-encoded, which is
         * also what makes a drawable / asset / data uri exportable.
         */
        private val RAW_COPY_IMAGE_EXTENSIONS = setOf(
            "jpg", "jpeg", "png", "webp", "gif", "bmp", "heic", "heif", "avif"
        )
        /**
         * The clip that is written next to a live wallpaper's still. Every
         * supported source (app storage, a provider clip, a picked video) is
         * copied into this one container, which is the extension the export
         * contract names.
         */
        private const val EXPORT_VIDEO_MIME = "video/mp4"
        /** Keys an exported record may use for its still, most specific first. */
        private val EXPORT_STILL_KEYS = arrayOf(
            "uri", "source", "url", "still", "stillUri", "image", "imageUri", "path"
        )
        /** Keys an exported record may use for the live clip, most specific first. */
        private val EXPORT_VIDEO_KEYS = arrayOf(
            "videoUri", "video", "clip", "videoPath", "videoSource"
        )
    }
}

/**
 * Log tag for the file-level wallpaper helpers below. Same value as
 * `WallpaperModule.TAG`, which is private to the companion and therefore not
 * reachable from top-level declarations.
 */
private const val SUPPORT_TAG = "WallflowWallpaper"

/** The pixel size of the display the wallpaper has to fill, with no margins. */
internal data class WallpaperSize(val width: Int, val height: Int)

/**
 * The exact wallpaper surface size.
 *
 * `resources.displayMetrics` is deliberately not the primary source: on many
 * devices it excludes the navigation bar, and a bitmap smaller than the display
 * is what launchers (ColorOS in particular) answer with their own crop / zoom on
 * the lock screen. This reads the whole display instead:
 *
 *  - API 30+: `WindowManager.maximumWindowMetrics`, the largest area the
 *    display can show, system bars included.
 *  - Older releases: `Display.getRealMetrics`, the only pre-30 way to see the
 *    real display size.
 *  - If neither is available (e.g. a context without a display): the regular
 *    DisplayMetrics, so a write still happens.
 *
 * The result never includes a margin: whatever is returned is the bitmap size
 * and the `suggestDesiredDimensions` argument.
 */
@Suppress("DEPRECATION")
internal fun exactWallpaperSize(context: Context): WallpaperSize {
    val windowManager = context.getSystemService(Context.WINDOW_SERVICE) as? WindowManager

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        try {
            val bounds = windowManager?.maximumWindowMetrics?.bounds
            if (bounds != null && bounds.width() > 0 && bounds.height() > 0) {
                return WallpaperSize(bounds.width(), bounds.height())
            }
        } catch (error: Throwable) {
            // A non-visual context can lack a display; the sources below still work.
            Log.w(SUPPORT_TAG, "maximumWindowMetrics unavailable", error)
        }
    }

    try {
        val metrics = DisplayMetrics()
        windowManager?.defaultDisplay?.getRealMetrics(metrics)
        if (metrics.widthPixels > 0 && metrics.heightPixels > 0) {
            return WallpaperSize(metrics.widthPixels, metrics.heightPixels)
        }
    } catch (error: Throwable) {
        Log.w(SUPPORT_TAG, "getRealMetrics unavailable", error)
    }

    val fallback = context.resources.displayMetrics
    return WallpaperSize(
        fallback.widthPixels.coerceAtLeast(1),
        fallback.heightPixels.coerceAtLeast(1)
    )
}

/**
 * Wallpaper flags for a preview / rule target. `"both"` (and any unknown
 * target) maps to `FLAG_SYSTEM or FLAG_LOCK`, which must be passed to a
 * **single** `setBitmap` call: two separate writes would let the OEM crop the
 * home and lock copies independently.
 */
internal fun wallpaperFlags(target: String): Int = when (target) {
    "lock" -> WallpaperManager.FLAG_LOCK
    "home" -> WallpaperManager.FLAG_SYSTEM
    else -> WallpaperManager.FLAG_SYSTEM or WallpaperManager.FLAG_LOCK
}

/**
 * A rule's `target` as the three-value contract the JS event carries
 * (`"lock"` / `"home"` / `"both"`). Anything unknown is the "both" write
 * [wallpaperFlags] already performs, so the payload can never name a surface
 * that was not written.
 */
internal fun wallpaperTargetName(target: String): String = when (target) {
    "lock" -> "lock"
    "home" -> "home"
    else -> "both"
}

/**
 * Prepares [manager] for an exact-size write, immediately before `setBitmap`:
 *
 *  - `suggestDesiredDimensions` declares the size of the bitmap that follows,
 *    so the wallpaper service keeps our pixels instead of scaling them to its
 *    own (OEM) dimension hint — the crop / zoom seen on ColorOS lock screens.
 *  - `setWallpaperOffsetSteps(0f, 0f)` pins the parallax offsets to zero, so a
 *    launcher cannot scroll a correctly sized bitmap off-centre.
 *
 * Both hints are best-effort: a wallpaper service that rejects either one (or
 * an OEM that locks the hints down) must not stop the wallpaper from being
 * written, so failures are logged and swallowed.
 */
internal fun hintExactWallpaper(manager: WallpaperManager, size: WallpaperSize) {
    try {
        manager.suggestDesiredDimensions(size.width, size.height)
    } catch (error: Throwable) {
        Log.w(SUPPORT_TAG, "suggestDesiredDimensions(${size.width}x${size.height}) failed", error)
    }
    try {
        manager.setWallpaperOffsetSteps(0f, 0f)
    } catch (error: Throwable) {
        Log.w(SUPPORT_TAG, "setWallpaperOffsetSteps(0, 0) failed", error)
    }
}
