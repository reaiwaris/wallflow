package com.wallflow

import android.app.WallpaperManager
import android.content.ComponentName
import android.content.Context
import android.content.SharedPreferences
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Shader
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.os.Build
import android.hardware.SensorManager
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.service.wallpaper.WallpaperService
import android.util.Log
import android.view.SurfaceHolder
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Method
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONArray
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.io.InputStream
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.roundToInt
import kotlin.math.sqrt

/**
 * The one reflection path that asks the OS to bind a live wallpaper
 * **programmatically** — `WallpaperManager.setWallpaperComponent(ComponentName)`
 * — shared by [ParallaxWallpaperService.selectDirectly] and
 * [WallpaperModule.bindLiveWallpaperDirectly] / [WallpaperModule.canBindLiveDirectly].
 *
 * Why reflection, and why it is often impossible
 * ---------------------------------------------
 * `setWallpaperComponent` is not in the public SDK (`android.jar` of API 37 has
 * no such method), so it can only be looked up reflectively. Even when the
 * lookup succeeds, the platform enforces the `SET_WALLPAPER_COMPONENT`
 * permission — `protectionLevel` `signature|privileged` — and hides the method
 * from non-SDK interface access on modern Android releases. A normal
 * third-party app therefore usually gets `NoSuchMethodException`,
 * `SecurityException` or `InvocationTargetException`; in that case the direct
 * bind is **impossible on this device**, and the only working route is the
 * system live-wallpaper picker (`ACTION_CHANGE_LIVE_WALLPAPER`), which the
 * caller opens when the apply answer reports `needsPick = true`.
 *
 * `canBindDirectly` reports the reflection lookup (so JS can decide the UX up
 * front); `bind` returns `false` on every refusal instead of throwing. Neither
 * method ever lets a `Throwable` escape — every failure is logged under the
 * `WallflowLive` tag.
 */
internal object LiveWallpaperBinder {

    /** The hidden method that selects a [WallpaperService] without the picker. */
    private const val METHOD_NAME = "setWallpaperComponent"

    /**
     * Looks the hidden method up, first as a public method, then as a declared
     * method (an OEM build may narrow its visibility). A hidden-API restriction
     * is reported as [NoSuchMethodException] by the platform and simply means
     * the direct bind is unavailable here.
     */
    private fun method(manager: WallpaperManager): Method? {
        return try {
            manager.javaClass.getMethod(METHOD_NAME, ComponentName::class.java)
        } catch (error: NoSuchMethodException) {
            Log.w(
                "WallflowLive",
                "public $METHOD_NAME(ComponentName) is unavailable; trying the declared method",
                error
            )
            try {
                manager.javaClass.getDeclaredMethod(METHOD_NAME, ComponentName::class.java)
                    .apply { isAccessible = true }
            } catch (fallback: Throwable) {
                // Expected on stock Android: hidden API + signature-only
                // permission. The caller must use the system picker instead.
                Log.w(
                    "WallflowLive",
                    "$METHOD_NAME(ComponentName) cannot be reached on this device; " +
                        "the system live-wallpaper picker is required",
                    fallback
                )
                null
            }
        } catch (error: Throwable) {
            Log.w("WallflowLive", "could not inspect $METHOD_NAME(ComponentName)", error)
            null
        }
    }

    /**
     * Whether the hidden method exists / is reachable through reflection on
     * this device. `true` means the direct bind is worth trying; it is not a
     * guarantee, because the actual invocation can still be refused with
     * `SecurityException` when the signature permission is not granted.
     */
    fun canBindDirectly(context: Context): Boolean {
        return try {
            val manager = WallpaperManager.getInstance(context)
            method(manager) != null
        } catch (error: Throwable) {
            Log.w("WallflowLive", "could not check the direct-bind API", error)
            false
        }
    }

    /**
     * Asks the OS to bind [component] itself, without opening the system
     * picker. Returns `true` only when the reflective invocation returned
     * normally. Every refusal — missing hidden method, denied
     * `SET_WALLPAPER_COMPONENT`, invocation failure, an OEM rejecting the
     * component — logs and returns `false`, which is the caller's signal to
     * fall back to the picker intent / report `needsPick`.
     */
    fun bind(context: Context, component: ComponentName): Boolean {
        return try {
            val manager = WallpaperManager.getInstance(context)
            val binder = method(manager)
            if (binder == null) {
                Log.w(
                    "WallflowLive",
                    "no direct-bind method; reporting needsPick / falling back to the system picker"
                )
                return false
            }
            binder.invoke(manager, component)
            Log.i("WallflowLive", "bound the live wallpaper directly: $component")
            true
        } catch (error: SecurityException) {
            Log.w(
                "WallflowLive",
                "setWallpaperComponent denied (SET_WALLPAPER_COMPONENT); " +
                    "reporting needsPick / falling back to the system picker",
                error
            )
            false
        } catch (error: InvocationTargetException) {
            Log.w(
                "WallflowLive",
                "setWallpaperComponent threw ${error.targetException}; " +
                    "reporting needsPick / falling back to the system picker",
                error
            )
            false
        } catch (error: IllegalArgumentException) {
            Log.w(
                "WallflowLive",
                "setWallpaperComponent rejected the component; " +
                    "reporting needsPick / falling back to the system picker",
                error
            )
            false
        } catch (error: Throwable) {
            Log.w(
                "WallflowLive",
                "setWallpaperComponent failed; reporting needsPick / falling back to the system picker",
                error
            )
            WallflowCrashLog.record(context, error, "LiveWallpaperBinder.bind")
            false
        }
    }
}

/**
 * vivo-style 光栅 — a **gyroscope parallax** live wallpaper, offered by the app as
 * a **lock-screen** feature.
 *
 * Why a `WallpaperService`
 * ------------------------
 * Android's only public route to a wallpaper that moves is a live wallpaper
 * that the system binds and asks for a `Surface`; `WallpaperManager.setBitmap`
 * (what [WallpaperModule.setWallpaper] writes) is always a still frame. There is
 * no "lock screen only" public API — a selected live wallpaper is painted on
 * **both** the home and the lock screen — so the app presents this engine as its
 * lock-screen wallpaper and says so in the UI.
 *
 * It is **preferably** selected without any system panel: [WallpaperModule] and
 * [RuleRunner] call [selectDirectly], which asks `WallpaperManager` to bind the
 * component itself through the hidden `setWallpaperComponent` API. That call is
 * refused on most devices (hidden API + the signature-only
 * `SET_WALLPAPER_COMPONENT` permission, see [LiveWallpaperBinder]); the failure
 * is logged, the currently set wallpaper is left untouched, and an interactive
 * apply reports `needsPick = true` so JS opens the system live-wallpaper picker
 * (`ACTION_CHANGE_LIVE_WALLPAPER`) as the fallback.
 *
 * Input
 * -----
 * [WallpaperModule.setParallaxWallpaper] validates 1..6 images, re-encodes them
 * into `files/parallax/layer-<n>.jpg` and stores their paths in [PREFS_NAME]
 * under [KEY_LAYERS]. Copying is deliberate: the wallpaper outlives the app that
 * set it, a `content://` grant can be revoked and a dev build's Metro url dies
 * with the dev server, so the engine only ever reads private files.
 *
 * Rendering — a slow, reversible dissolve
 * ---------------------------------------
 * The selected photos form a **loop** whose float position `p` follows the
 * phone's lateral tilt. The integer part of `p` is the base photo and its
 * fractional part is the progress of one step toward the *next* photo: the
 * base stays opaque and the next photo fades in over it with `p*p*(3-2p)`.
 * Because the fractional part always blends base -> next, reversing the tilt
 * simply eases the same pair back — there is no snap-back or page switch. A
 * step is eased with the same smoothstep over the whole interval, so it leaves
 * and arrives at rest, never overshoots, and settles without a rubber band.
 * The sensor target is mapped with [ANGLE_PER_PHOTO_DEGREES] (~15°) of tilt per
 * photo, and the *drawn* position is low-passed toward that target every frame
 * ([POSITION_SMOOTHING_ALPHA]) so a quick tilt glides instead of jumping. Both
 * photos are centre-covered to the surface. The end wraps back to the first
 * photo, so the selected images loop. At most two bitmaps are painted per frame
 * (only one while a photo sits still), and the draw loop allocates nothing. If
 * a bitmap was recycled, the whole frame is skipped rather than drawn or
 * allowed to crash.
 *
 * Sensor
 * ------
 * [Sensor.TYPE_GYROSCOPE]'s yaw rate is integrated for the smooth, high-rate
 * part of the motion, while [Sensor.TYPE_ACCELEROMETER] supplies the lateral
 * tilt angle from the gravity vector. The gyro integration is continuously
 * pulled back to that gravity-derived angle, so the mapping is absolute (a held
 * tilt keeps its photo and returning to an earlier tilt returns to its photo)
 * instead of accumulating gyro drift. One photo is
 * [ANGLE_PER_PHOTO_DEGREES] (~15°) of lateral tilt, with a
 * [TILT_DEAD_ZONE_DEGREES] (1.5°) dead zone around the resting pose. A device
 * without a gyroscope still gets the absolute gravity-angle mapping; a device
 * without an accelerometer falls back to the integrated gyro angle. Redraws are
 * throttled to [FRAME_INTERVAL_MS].
 *
 * Lifecycle: sensors are registered only while the wallpaper is visible. The
 * decoded layers are the prepared-bitmap cache: they are kept when the surface
 * is destroyed (the common screen-off / lock transition) and reused by the
 * next surface creation without a decode, and are recycled only when the stack
 * changes or the engine is destroyed. Every step is logged under [TAG]
 * (`WallflowParallax`) together with the measured sensor rate.
 */
class ParallaxWallpaperService : WallpaperService() {

    override fun onCreate() {
        super.onCreate()
        Log.i(
            TAG,
            "service onCreate; effective angle per photo: " +
                "${"%.1f".format(ANGLE_PER_PHOTO_DEGREES)}° " +
                "(dead zone ${"%.1f".format(TILT_DEAD_ZONE_DEGREES)}°)"
        )
    }

    override fun onCreateEngine(): Engine {
        Log.i(TAG, "service onCreateEngine")
        return ParallaxEngine()
    }

    override fun onDestroy() {
        Log.i(TAG, "service onDestroy")
        super.onDestroy()
    }

    /**
     * One engine per wallpaper surface. Everything expensive (the decoded
     * layers, the sensor registration, the draw callbacks) is owned here so
     * [onDestroy] can release it; the engine is recreated when the system drops
     * the wallpaper surface, which is why the layers are reloaded there.
     */
    private inner class ParallaxEngine : Engine(), SensorEventListener,
        SharedPreferences.OnSharedPreferenceChangeListener {

        private val appContext: Context = this@ParallaxWallpaperService

        /**
         * Lazily opened so a prefs failure during engine construction can never
         * take the wallpaper service down; every callback that touches it is
         * guarded as well.
         */
        private val preferences: SharedPreferences by lazy { prefs(appContext) }

        /** Every engine callback, sensor event and surface touch runs here. */
        private val handler = Handler(Looper.getMainLooper())

        /** Centre-crop paint for the one or two pages of a frame. */
        private val layerPaint = Paint(Paint.FILTER_BITMAP_FLAG or Paint.DITHER_FLAG)

        /**
         * Scratch destination for one photo, reused by both draws of a frame:
         * the render loop must not allocate.
         */
        private val frameRect = RectF()

        /** Cached placeholder gradient; [placeholderMatrix] scales it to any height. */
        private val placeholderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            shader = LinearGradient(
                0f,
                0f,
                0f,
                1f,
                PLACEHOLDER_TOP,
                PLACEHOLDER_BOTTOM,
                Shader.TileMode.CLAMP
            )
        }
        private val placeholderMatrix = Matrix()

        /** The surface holder currently handed to us, null while it is destroyed. */
        private var surfaceHolder: SurfaceHolder? = null

        /** Whether the launcher currently shows the wallpaper (and sensors run). */
        private var visible = false

        /** Guards every callback fired after [onDestroy]. */
        private var destroyed = false

        /** The decoded pager photos, in the order the app supplied them. */
        private var layers: List<Bitmap> = emptyList()
        private var layersSignature: String = ""

        // ------------------------------------------------------------------ sensor

        private var sensorManager: SensorManager? = null
        private var sensorRegistered = false

        /**
         * "gyroscope+accelerometer" / "gyroscope" / "accelerometer" / "none",
         * for the periodic rate log.
         */
        private var sensorKind = "none"
        private var sensorName = "none"

        /** Uptime millis of the previous gyroscope sample, 0 when none was taken yet. */
        private var lastGyroSampleAt = 0L

        /** Samples in the current rate window, and when that window started. */
        private var sampleCount = 0
        private var rateWindowStart = 0L

        /**
         * The fused lateral tilt angle in radians. While the accelerometer is
         * available this is an absolute gravity-derived angle (the gyro fills
         * in between accelerometer samples); without one it is the integrated
         * gyro angle relative to the sensor start.
         */
        private var tiltAngle = 0f

        /**
         * The fused angle that corresponds to the current pager position
         * when the sensors (re)start. [resetSensorState] initialises
         * [tiltAngle] to it, which keeps the pager on its photo across
         * screen off/on instead of jumping back to the first image.
         */
        private var anchorAngle = 0f

        /**
         * The absolute gravity angle that maps to [anchorAngle], i.e. the offset
         * subtracted from [tiltAngle] to get the relative tilt. `NaN` until the
         * first accelerometer sample (or for the whole session on a device with
         * no accelerometer).
         */
        private var baseTiltAngle = Float.NaN

        /**
         * The pager position the sensors currently ask for, wrapped into
         * `[0, layerCount)`. [position] eases toward it on every frame.
         */
        private var targetPosition = 0f

        /**
         * The pager position actually drawn, wrapped into `[0, layerCount)`:
         * its integer part is the base photo and its fraction the dissolve
         * progress toward the next photo. It lags [targetPosition] through the
         * per-frame low-pass in [advancePosition].
         */
        private var position = 0f

        /** Low-passed gyroscope yaw rate (rad/s) that advances [tiltAngle]. */
        private var gyroRate = 0f

        /** The position of the last posted frame, so a no-op redraw can be skipped. */
        private var renderedPosition = Float.NaN

        // -------------------------------------------------------------------- draw

        private var drawPosted = false

        private val drawRunnable = Runnable {
            drawPosted = false
            try {
                render()
            } catch (error: Throwable) {
                Log.e(TAG, "wallpaper frame failed; keeping the last frame", error)
                WallflowCrashLog.record(appContext, error, "ParallaxWallpaperService.drawRunnable")
            }
        }

        init {
            try {
                Log.i(
                    TAG,
                    "engine created: ${layerPaths(appContext).size} stored photo(s), " +
                        "${storedSelection(appContext).size} selected id(s)"
                )
                // Evidence for `WallpaperModule.setParallaxWallpaper`'s `needsPick`:
                // the OS refuses to report the current wallpaper on some OEM builds,
                // so a bind recorded here stands in for `getWallpaperInfo`.
                recordEngineBound()
                preferences.registerOnSharedPreferenceChangeListener(this)
            } catch (error: Throwable) {
                // A broken prefs backend / display metrics must not crash the
                // wallpaper engine: the placeholder frame is still painted.
                Log.e(TAG, "engine initialisation degraded to the static frame", error)
                WallflowCrashLog.record(appContext, error, "ParallaxWallpaperService.init")
            }
        }

        /**
         * Runs one engine callback and degrades to a static, centred frame when
         * anything throws.
         *
         * Every callback and sensor event goes through this: a live wallpaper
         * runs in a system-managed process, so an uncaught exception is a
         * wallpaper 闪退 (and often the app dies with it). A recovered failure
         * leaves the last painted frame / the first photo on screen instead.
         */
        private fun guarded(where: String, block: () -> Unit) {
            try {
                block()
            } catch (error: Throwable) {
                Log.e(TAG, "$where failed; degrading to a static frame", error)
                WallflowCrashLog.record(
                    appContext,
                    error,
                    "ParallaxWallpaperService.$where"
                )
                degradeToStatic()
            }
        }

        /** Stop the sensor feed and repaint the current photo; never throws. */
        private fun degradeToStatic() {
            try {
                stopSensors()
            } catch (error: Throwable) {
                Log.w(TAG, "could not stop the sensor feed while degrading", error)
            }
            try {
                drawNow()
            } catch (error: Throwable) {
                // render() already keeps the previous frame on every failure.
                Log.w(TAG, "could not paint the static frame", error)
            }
        }

        /** Stamp "the system bound this engine" for the app's selection check. */
        private fun recordEngineBound() {
            try {
                val boundAt = System.currentTimeMillis()
                preferences.edit()
                    .putLong(KEY_ENGINE_BOUND_AT, boundAt)
                    .apply()
                Log.i(TAG, "engine bound at $boundAt")
            } catch (error: Throwable) {
                Log.w(TAG, "could not record the engine bind", error)
            }
        }

        // -------------------------------------------------------------- surface

        override fun onSurfaceCreated(holder: SurfaceHolder) {
            guarded("onSurfaceCreated") {
                surfaceHolder = holder
                Log.i(TAG, "onSurfaceCreated")
                loadLayers()
                resetSensorState()
                drawNow()
                // Runs only when the wallpaper is visible; onVisibilityChanged(true)
                // also calls it, and both are idempotent.
                startSensors()
            }
        }

        override fun onSurfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
            guarded("onSurfaceChanged") {
                surfaceHolder = holder
                Log.i(TAG, "onSurfaceChanged ${width}x$height format=$format")
                // A resize / rotation hands us a new, empty buffer: repaint the
                // current page immediately instead of waiting for a sensor event.
                drawNow()
            }
        }

        override fun onSurfaceDestroyed(holder: SurfaceHolder) {
            Log.i(TAG, "onSurfaceDestroyed")
            // Never paint into a surface the system already tore down, even if
            // the cleanup below fails.
            surfaceHolder = null
            guarded("onSurfaceDestroyed") {
                handler.removeCallbacks(drawRunnable)
                drawPosted = false
                stopSensors()
                // Keep the decoded layers: the system destroys this surface on
                // the screen-off / lock transition, and the next
                // onSurfaceCreated must paint the same photos immediately
                // instead of decoding them again. The cached bitmap is released
                // by loadLayers on a stack change and by engine onDestroy.
                resetSensorState()
            }
        }

        override fun onVisibilityChanged(visible: Boolean) {
            guarded("onVisibilityChanged") {
                Log.i(TAG, "onVisibilityChanged visible=$visible")
                this@ParallaxEngine.visible = visible
                if (visible) {
                    if (layers.isEmpty()) loadLayers()
                    startSensors()
                    drawNow()
                } else {
                    // Keep the pager where it is: stopping the sensor must not
                    // cut back to the first photo when the screen is turned off.
                    stopSensors()
                }
            }
        }

        override fun onDestroy() {
            Log.i(TAG, "engine onDestroy")
            destroyed = true
            try {
                handler.removeCallbacksAndMessages(null)
                drawPosted = false
                stopSensors()
                releaseLayers()
                preferences.unregisterOnSharedPreferenceChangeListener(this)
                surfaceHolder = null
            } catch (error: Throwable) {
                Log.e(TAG, "engine cleanup failed; releasing what is left", error)
                WallflowCrashLog.record(appContext, error, "ParallaxWallpaperService.onDestroy")
            } finally {
                try {
                    super.onDestroy()
                } catch (error: Throwable) {
                    Log.w(TAG, "Engine.onDestroy failed", error)
                }
            }
        }

        // -------------------------------------------------------------- sensors

        /**
         * Registers every sensor the engine can use: the gyroscope for smooth
         * integration, the accelerometer for the absolute gravity angle. Both
         * run together when the device has them, so the gravity vector can keep
         * correcting the integrated gyro angle. A device with only one of the two
         * keeps working (gravity-only / gyro-only), and a device with neither
         * stays on the first photo instead of failing.
         */
        private fun startSensors() {
            if (destroyed || !visible || sensorRegistered) return
            val manager = try {
                appContext.getSystemService(Context.SENSOR_SERVICE) as? SensorManager
            } catch (error: Throwable) {
                Log.w(TAG, "no SensorManager; the wallpaper stays on the first photo", error)
                null
            }
            if (manager == null) {
                Log.w(TAG, "no SensorManager; the wallpaper stays on the first photo")
                return
            }
            sensorManager = manager
            resetSensorState()

            val gyroscope = querySensor(manager, Sensor.TYPE_GYROSCOPE, "gyroscope")
            val accelerometer =
                querySensor(manager, Sensor.TYPE_ACCELEROMETER, "accelerometer")
            if (gyroscope == null && accelerometer == null) {
                sensorKind = "none"
                sensorName = "none"
                Log.w(
                    TAG,
                    "no gyroscope or accelerometer; the wallpaper stays on the first photo"
                )
                return
            }

            val gyroRegistered = gyroscope != null && registerSensor(
                manager,
                gyroscope,
                "gyroscope",
                "ParallaxWallpaperService.registerGyroscope"
            )
            val accelerometerRegistered = accelerometer != null && registerSensor(
                manager,
                accelerometer,
                "accelerometer",
                "ParallaxWallpaperService.registerAccelerometer"
            )
            if (!gyroRegistered && !accelerometerRegistered) {
                sensorKind = "none"
                sensorName = "none"
                Log.w(TAG, "the sensors refused registration; the wallpaper stays on the first photo")
                return
            }

            sensorRegistered = true
            sensorKind = when {
                gyroRegistered && accelerometerRegistered -> "gyroscope+accelerometer"
                gyroRegistered -> "gyroscope"
                else -> "accelerometer"
            }
            sensorName = listOfNotNull(
                gyroscope?.name?.takeIf { gyroRegistered },
                accelerometer?.name?.takeIf { accelerometerRegistered }
            ).joinToString("+")
            Log.i(
                TAG,
                "sensor(s) registered: $sensorName type=$sensorKind " +
                    "delay=${SensorManager.SENSOR_DELAY_GAME}us"
            )
        }

        /** One `getDefaultSensor`, with the OEM throw turned into `null`. */
        private fun querySensor(manager: SensorManager, type: Int, label: String): Sensor? =
            try {
                manager.getDefaultSensor(type)
            } catch (error: Throwable) {
                // Some OEM builds throw instead of returning null while the
                // sensor service is restarting.
                Log.w(TAG, "could not query the $label", error)
                null
            }

        /**
         * Registers one listener; a missing / revoked sensor permission or a
         * dead sensor service must never let `registerListener` kill the
         * wallpaper.
         */
        private fun registerSensor(
            manager: SensorManager,
            sensor: Sensor,
            label: String,
            crashWhere: String
        ): Boolean =
            try {
                val registered = manager.registerListener(
                    this,
                    sensor,
                    SensorManager.SENSOR_DELAY_GAME,
                    handler
                )
                if (!registered) {
                    Log.w(TAG, "$label present but refused registration")
                }
                registered
            } catch (error: Throwable) {
                Log.w(TAG, "$label registration threw", error)
                WallflowCrashLog.record(appContext, error, crashWhere)
                false
            }

        /** Stops the sensor feed; the pager stays on its current photo. */
        private fun stopSensors() {
            val manager = sensorManager
            if (manager != null && sensorRegistered) {
                try {
                    manager.unregisterListener(this)
                    Log.i(TAG, "sensor unregistered ($sensorKind)")
                } catch (error: Throwable) {
                    // A dead sensor service must not stop the surface cleanup.
                    Log.w(TAG, "could not unregister the sensor listener", error)
                }
            }
            sensorRegistered = false
            sensorKind = "none"
            sensorName = "none"
            resetSensorState()
        }

        override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {
            try {
                // Accuracy is irrelevant for a relative pager position; log it
                // at verbose level only so a broken sensor is still diagnosable.
                Log.v(TAG, "sensor accuracy changed: ${sensor?.name ?: "unknown"} -> $accuracy")
            } catch (error: Throwable) {
                Log.w(TAG, "accuracy callback failed", error)
            }
        }

        override fun onSensorChanged(event: SensorEvent) {
            guarded("onSensorChanged") {
                if (destroyed || !sensorRegistered) return@guarded
                val now = SystemClock.elapsedRealtime()
                logSensorRate(now)

                when (event.sensor.type) {
                    Sensor.TYPE_GYROSCOPE -> {
                        // The gyroscope owns its own timing: accelerometer
                        // samples interleave with it, and using their timestamps
                        // would under-integrate every yaw interval.
                        val dt = if (lastGyroSampleAt == 0L) {
                            0f
                        } else {
                            ((now - lastGyroSampleAt) / 1000f)
                                .coerceIn(0f, MAX_SAMPLE_STEP_SECONDS)
                        }
                        lastGyroSampleAt = now
                        followGyroscope(event.values, dt)
                    }
                    Sensor.TYPE_ACCELEROMETER -> followAccelerometer(event.values)
                    else -> return@guarded
                }

                // Skip the surface lock when the sensor target is already within
                // a visible-amount of the drawn position: a still phone must
                // not redraw at 50 fps.
                if (renderedPosition.isNaN() ||
                    abs(positionDelta()) > DRAW_EPSILON_POSITION
                ) {
                    requestDraw()
                }
            }
        }

        /**
         * Integrates the gyroscope's lateral yaw rate into [tiltAngle].
         *
         * The filtered rate is integrated over [dt]; the accelerometer's gravity
         * angle (see [followAccelerometer]) pulls that integral back to the
         * absolute orientation, so this is the fast, smooth half of the fusion
         * and cannot accumulate drift on its own.
         *
         * `values[1]` is the rotation about the screen's y axis. Turning the
         * phone to the right yields a negative yaw, hence the negation, so the
         * pager moves forward as the phone turns right.
         */
        private fun followGyroscope(values: FloatArray, dt: Float) {
            if (dt <= 0f) return
            val rawYaw = -values[1]
            gyroRate += (rawYaw - gyroRate) * GYRO_FILTER_ALPHA
            if (abs(gyroRate) < GYRO_DEAD_ZONE_RAD_PER_SEC) return
            tiltAngle += gyroRate * dt
            updatePositionFromTilt()
        }

        /**
         * Uses the accelerometer's gravity vector as the absolute lateral tilt
         * angle and corrects the integrated gyro angle toward it.
         *
         * `atan2(ax, length(ay, az))` is the roll angle around the screen's
         * forward axis, with `ax` the lateral gravity component: it grows with
         * the lateral tilt without the small-angle approximation, and unlike
         * accumulating a per-sample delta it maps a held angle to a fixed photo.
         * The first sample captures the offset that keeps the current pager
         * photo, so resuming the sensor never jumps; every later sample nudges
         * the fused angle by [GRAVITY_CORRECTION_ALPHA] toward the gravity
         * angle.
         */
        private fun followAccelerometer(values: FloatArray) {
            val gravityAngle = gravityTilt(values)
            if (baseTiltAngle.isNaN()) {
                // Keep the relative tilt the gyro built up since the sensor
                // (re)started, but re-express it against the absolute gravity
                // angle from here on.
                val relative = tiltAngle
                baseTiltAngle = gravityAngle - relative
                tiltAngle = gravityAngle
            } else {
                tiltAngle +=
                    shortestAngleDelta(gravityAngle, tiltAngle) * GRAVITY_CORRECTION_ALPHA
            }
            updatePositionFromTilt()
        }

        /** Lateral roll angle (radians) of the gravity vector. */
        private fun gravityTilt(values: FloatArray): Float {
            val ax = values[0]
            val lateral = sqrt(values[1] * values[1] + values[2] * values[2])
            if (ax == 0f && lateral == 0f) return 0f
            return atan2(ax.toDouble(), lateral.toDouble()).toFloat()
        }

        /** The shortest signed angle from [current] to [target], in [-π, π]. */
        private fun shortestAngleDelta(target: Float, current: Float): Float {
            var delta = target - current
            while (delta > PI_FLOAT) delta -= TWO_PI
            while (delta < -PI_FLOAT) delta += TWO_PI
            return delta
        }

        /** Carousel photos represented by a relative tilted angle. */
        private fun photosForTilt(angle: Float): Float {
            val magnitude = abs(angle)
            if (magnitude <= TILT_DEAD_ZONE_RADIANS) return 0f
            val photos = (magnitude - TILT_DEAD_ZONE_RADIANS) / ANGLE_PER_PHOTO_RADIANS
            return if (angle < 0f) -photos else photos
        }

        /** Inverse of [photosForTilt]; used to keep the photo across a restart. */
        private fun angleForPhotos(photos: Float): Float {
            if (photos <= 0f) return 0f
            return photos * ANGLE_PER_PHOTO_RADIANS + TILT_DEAD_ZONE_RADIANS
        }

        /**
         * Rewrites [targetPosition] from the fused tilt. The position is
         * absolute in the current sensor session (a held angle does not creep)
         * and wraps into `[0, layerCount)`, so returning to an earlier angle
         * shows the same photo and the sequence loops. The drawn [position]
         * follows this target smoothly in [advancePosition].
         */
        private fun updatePositionFromTilt() {
            val count = layers.size
            if (count <= 0) return
            val relative =
                if (baseTiltAngle.isNaN()) tiltAngle else tiltAngle - baseTiltAngle
            var next = photosForTilt(relative) % count.toFloat()
            if (next < 0f) next += count
            targetPosition = next
        }

        /**
         * Signed distance from the drawn [position] to [targetPosition] along
         * the shortest path around the photo loop. Going through the wrap this
         * way keeps a tilt that crosses the last -> first boundary from easing
         * through every photo in between; the direction is preserved, so the
         * dissolve can be reversed at any point.
         */
        private fun positionDelta(): Float {
            val count = layers.size
            if (count <= 0) return 0f
            val countF = count.toFloat()
            var delta = targetPosition - position
            while (delta > countF / 2f) delta -= countF
            while (delta < -countF / 2f) delta += countF
            return delta
        }

        /**
         * Moves the drawn [position] one frame toward [targetPosition]:
         * `position = lerp(position, target, POSITION_SMOOTHING_ALPHA)`.
         * Wrapping back into `[0, layerCount)` after the step keeps the draw
         * code's base/fraction split valid while still allowing motion in both
         * directions (the fractional part always blends base -> next).
         */
        private fun advancePosition() {
            val count = layers.size
            if (count <= 0) return
            val delta = positionDelta()
            if (delta == 0f) return
            val countF = count.toFloat()
            var next = position + delta * POSITION_SMOOTHING_ALPHA
            next %= countF
            if (next < 0f) next += countF
            position = next
        }

        /** Whether the drawn position still has to catch up with the target. */
        private fun positionSmoothingPending(): Boolean =
            layers.isNotEmpty() && abs(positionDelta()) > DRAW_EPSILON_POSITION

        /**
         * Clears the sensor filters and timing. The current pager target is
         * kept: the fused angle is re-anchored to it, so hiding and showing the
         * wallpaper resumes on the same photo.
         */
        private fun resetSensorState() {
            gyroRate = 0f
            lastGyroSampleAt = 0L
            sampleCount = 0
            rateWindowStart = 0L
            renderedPosition = Float.NaN
            baseTiltAngle = Float.NaN
            anchorAngle = angleForPhotos(targetPosition)
            tiltAngle = anchorAngle
        }

        /** Returns the pager to the first photo, e.g. after a new stack loads. */
        private fun resetPosition() {
            position = 0f
            targetPosition = 0f
            renderedPosition = Float.NaN
        }

        /**
         * Emits the measured sensor rate every [SENSOR_RATE_LOG_MS], so a bug
         * report can tell "the gyroscope never fired" from "it fired at 5 Hz".
         */
        private fun logSensorRate(now: Long) {
            if (rateWindowStart == 0L) {
                rateWindowStart = now
                sampleCount = 0
                return
            }
            sampleCount += 1
            val elapsed = now - rateWindowStart
            if (elapsed < SENSOR_RATE_LOG_MS) return
            val hz = sampleCount * 1000f / elapsed
            Log.i(
                TAG,
                "sensor rate: ${"%.1f".format(hz)} Hz ($sensorKind, $sensorName, " +
                    "delay=${SensorManager.SENSOR_DELAY_GAME}us)"
            )
            sampleCount = 0
            rateWindowStart = now
        }

        // --------------------------------------------------------------- drawing

        /** Schedules one frame; repeated sensor events within a frame coalesce. */
        private fun requestDraw() {
            if (destroyed || !visible || surfaceHolder == null || drawPosted) return
            drawPosted = true
            handler.postDelayed(drawRunnable, FRAME_INTERVAL_MS)
        }

        /** Paints immediately, cancelling a pending throttled frame. */
        private fun drawNow() {
            handler.removeCallbacks(drawRunnable)
            drawPosted = false
            render()
        }

        /**
         * Paints the current dissolve frame into the wallpaper surface.
         *
         * The drawn [position] advances one smoothing step toward the sensor
         * target per frame, and the next frame is scheduled only while that gap
         * is still visible, so a settled photo stops redrawing.
         *
         * Never throws: a lock that fails (a surface the system already tore
         * down, or one another producer owns) leaves the last frame in place
         * instead of taking the wallpaper process down.
         */
        private fun render() {
            val holder = surfaceHolder ?: return
            if (destroyed) return
            // A surface the system already tore down must never be locked as a
            // canvas: lockCanvas() on it is one of the classic wallpaper crashes.
            val surface = try {
                holder.surface
            } catch (error: Throwable) {
                Log.w(TAG, "could not read the wallpaper surface", error)
                null
            }
            if (surface == null || !surface.isValid) {
                Log.w(TAG, "wallpaper surface is gone; keeping the last frame")
                return
            }

            /*
             * Hardware canvas: two full-screen bitmaps blended every frame are
             * cheap on the GPU and expensive on a software canvas, which is what
             * made the wallpaper feel a step behind the in-app preview. Fall back
             * to the software canvas only on API < 26 or when the hardware one
             * is refused.
             */
            val canvas = try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    holder.lockHardwareCanvas()
                } else {
                    holder.lockCanvas()
                }
            } catch (error: Throwable) {
                try {
                    holder.lockCanvas()
                } catch (fallback: Throwable) {
                    Log.w(TAG, "could not lock the wallpaper canvas", fallback)
                    null
                }
            }
            if (canvas == null) {
                Log.w(TAG, "wallpaper canvas unavailable; keeping the last frame")
                return
            }

            try {
                val width = canvas.width
                val height = canvas.height
                if (width <= 0 || height <= 0) return

                val current = layers
                var painted = false
                if (current.isEmpty()) {
                    canvas.drawColor(BACKGROUND)
                    drawPlaceholder(canvas, width, height)
                    renderedPosition = position
                    painted = true
                } else {
                    // Advance the temporal smoothing once per frame, before the
                    // frame is drawn, so the drawn position never jumps.
                    advancePosition()
                    if (drawFrame(canvas, current, width, height)) {
                        renderedPosition = position
                        painted = true
                    }
                }

                // Keep easing while the drawn position is still catching up;
                // once it has settled there is nothing left to redraw.
                if (painted && positionSmoothingPending()) requestDraw()
            } catch (error: Throwable) {
                Log.w(TAG, "could not paint the parallax photo", error)
            } finally {
                try {
                    holder.unlockCanvasAndPost(canvas)
                } catch (error: Throwable) {
                    Log.w(TAG, "could not post the parallax frame", error)
                }
            }
        }

        /**
         * Paints one frame of the dissolve.
         *
         * The wrapped [position] is split into its integer base photo and the
         * fractional progress `p` toward the **next** photo. The base is painted
         * opaque and the next photo is painted over it with alpha
         * `smoothstep(p) = p*p*(3-2p)`, which is continuous over the whole step
         * (zero slope at both ends, so the change eases in and out). Because the
         * fractional part always blends base -> next, reversing direction simply
         * fades the same pair back — there is no snap-back or pair switch until
         * the integer part actually changes. The end wraps back to the first
         * photo, so the sequence loops.
         *
         * Only these two bitmaps are ever considered: the base and the next
         * photo. If either was recycled the whole frame is skipped (returns
         * `false`, painting nothing) so the previous frame stays on screen and
         * no recycled bitmap is handed to the canvas. Nothing is allocated; the
         * scratch [frameRect] and [layerPaint] are reused.
         */
        private fun drawFrame(
            canvas: Canvas,
            photos: List<Bitmap>,
            width: Int,
            height: Int
        ): Boolean {
            val count = photos.size
            if (count <= 0) return false

            var wrapped = position % count.toFloat()
            if (wrapped < 0f) wrapped += count
            val whole = floor(wrapped)
            val baseIndex = whole.toInt().coerceIn(0, count - 1)
            val fraction = (wrapped - whole).coerceIn(0f, 1f)

            val base = photos[baseIndex]
            if (!bitmapDrawable(base)) return false

            // At most one more bitmap: the next photo, and only while there is
            // still a dissolve left. A single photo never has a next one.
            val incoming: Bitmap? = if (count > 1 && fraction > DRAW_EPSILON_POSITION) {
                photos[(baseIndex + 1) % count].takeIf { bitmapDrawable(it) }
            } else {
                null
            }
            if (count > 1 && fraction > DRAW_EPSILON_POSITION && incoming == null) {
                // The next photo is unusable: skip the frame instead of
                // showing a half-applied fade or crashing on a recycled bitmap.
                return false
            }

            // Everything is valid: clear the surface and paint the pair.
            canvas.drawColor(BACKGROUND)
            val previousAlpha = layerPaint.alpha
            try {
                // Complementary dissolve: the old photo dims as the new one
                // rises, so the two always sum to one and neither is drawn
                // fully opaque under the other (that would read as a double
                // exposure), while the frame never dips to black.
                val blend = easePageStep(fraction)
                layerPaint.alpha = ((1f - blend) * 255f).toInt().coerceIn(0, 255)
                drawPage(canvas, base, width, height)
                if (incoming != null) {
                    layerPaint.alpha = (blend * 255f).toInt().coerceIn(0, 255)
                    drawPage(canvas, incoming, width, height)
                } else {
                    layerPaint.alpha = 255
                    drawPage(canvas, base, width, height)
                }
            } finally {
                layerPaint.alpha = previousAlpha
            }
            return true
        }

        /** Whether [bitmap] can be handed to the canvas: decoded and non-empty. */
        private fun bitmapDrawable(bitmap: Bitmap): Boolean =
            !bitmap.isRecycled && bitmap.width > 0 && bitmap.height > 0

        /**
         * Eases one dissolve step: `p*p*(3-2p)`.
         *
         * Zero slope at both ends, so the incoming photo settles instead of
         * slamming into place or springing past it (the "no rubber band"
         * requirement); a peak slope of 1.5 in the middle keeps the ~15° step
         * moving while the whole interval stays continuous.
         */
        private fun easePageStep(progress: Float): Float {
            val p = progress.coerceIn(0f, 1f)
            return p * p * (3f - 2f * p)
        }

        /**
         * Paints one full-screen photo, centre-covered.
         *
         * The destination rect is tracked in [frameRect] and the photo is drawn
         * through [layerPaint] (whose alpha the dissolve controls). Nothing is
         * allocated; a recycled / empty bitmap is skipped defensively even
         * though [drawFrame] already filtered it.
         */
        private fun drawPage(canvas: Canvas, bitmap: Bitmap, width: Int, height: Int) {
            if (!bitmapDrawable(bitmap)) return
            val scale = CoverGeometry.coverScale(bitmap.width, bitmap.height, width, height)
            if (scale <= 0f) return

            val drawnWidth = bitmap.width * scale
            val drawnHeight = bitmap.height * scale
            val left = (width - drawnWidth) / 2f
            val top = (height - drawnHeight) / 2f
            frameRect.set(left, top, left + drawnWidth, top + drawnHeight)
            canvas.drawBitmap(bitmap, null, frameRect, layerPaint)
        }

        /** The gradient shown until the app has stored any photo; allocation-free. */
        private fun drawPlaceholder(canvas: Canvas, width: Int, height: Int) {
            placeholderMatrix.setScale(1f, height.toFloat())
            placeholderPaint.shader?.setLocalMatrix(placeholderMatrix)
            canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), placeholderPaint)
        }

        // ------------------------------------------------------------ preferences

        /**
         * The app stored a new stack while the wallpaper is already live. The
         * code re-decodes on the engine's own thread, because
         * `commit()` notifies in-process listeners synchronously on the writer's
         * thread.
         */
        override fun onSharedPreferenceChanged(sharedPreferences: SharedPreferences?, key: String?) {
            try {
                if (destroyed) return
                if (key != KEY_LAYERS && key != KEY_FRAMING_REVISION) return
                handler.post {
                    guarded("onSharedPreferenceChanged") {
                        if (destroyed) return@guarded
                        Log.i(TAG, "layer list changed; reloading")
                        layersSignature = ""
                        loadLayers()
                        resetSensorState()
                        drawNow()
                    }
                }
            } catch (error: Throwable) {
                // A prefs listener must never take the wallpaper down.
                Log.w(TAG, "could not handle the layer preference change", error)
                WallflowCrashLog.record(
                    appContext,
                    error,
                    "ParallaxWallpaperService.onSharedPreferenceChanged"
                )
            }
        }

        /**
         * Decodes the stored files into [layers]. Reuses the current bitmaps when
         * the preference still names the same files, and skips (with a log) a
         * file that is missing or undecodable instead of losing the whole
         * pager. A changed stack restarts the pager on its first photo.
         */
        /**
         * Re-composes one decoded layer with the user's saved framing: cover the
         * screen, scale about the centre, translate by the dp offset, then crop.
         * Mirrors what the still-wallpaper writer does for the same photo.
         */
        private fun framedLayer(bitmap: Bitmap, framing: FloatArray?): Bitmap {
            if (framing == null) return bitmap
            return try {
                val metrics = appContext.resources.displayMetrics
                val screenW = metrics.widthPixels
                val screenH = metrics.heightPixels
                if (screenW <= 0 || screenH <= 0) return bitmap
                val out = Bitmap.createBitmap(screenW, screenH, Bitmap.Config.ARGB_8888)
                val canvas = Canvas(out)
                val cover = maxOf(
                    screenW.toFloat() / bitmap.width,
                    screenH.toFloat() / bitmap.height
                )
                val scale = cover * framing[0]
                val drawnW = bitmap.width * scale
                val drawnH = bitmap.height * scale
                val left = (screenW - drawnW) / 2f + framing[1] * metrics.density
                val top = (screenH - drawnH) / 2f + framing[2] * metrics.density
                val paint = Paint(Paint.FILTER_BITMAP_FLAG or Paint.ANTI_ALIAS_FLAG)
                canvas.drawBitmap(bitmap, null, RectF(left, top, left + drawnW, top + drawnH), paint)
                if (bitmap !== out && !bitmap.isRecycled) bitmap.recycle()
                out
            } catch (error: Throwable) {
                Log.w(TAG, "could not apply the saved framing; using the centre crop", error)
                bitmap
            }
        }

        private fun loadLayers() {
            val paths = layerPaths(appContext).take(MAX_LAYERS)
            val signature = paths.joinToString("\n")
            if (layers.isNotEmpty() && signature == layersSignature) return

            releaseLayers()
            layersSignature = signature
            if (paths.isEmpty()) {
                Log.i(TAG, "no photos stored yet; showing the placeholder")
                return
            }

            val limit = maxLayerDimension()
            val loaded = ArrayList<Bitmap>(paths.size)
            for (path in paths) {
                val decoded = try {
                    ParallaxSources.decode(appContext, path, limit)
                } catch (error: Throwable) {
                    Log.w(TAG, "layer could not be decoded: $path", error)
                    null
                }
                if (decoded != null) {
                    loaded.add(decoded)
                } else {
                    Log.w(TAG, "skipping unreadable photo: $path")
                }
            }
            layers = loaded
            Log.i(TAG, "loaded ${loaded.size} of ${paths.size} photo(s), up to ${limit}px")
        }

        /** Recycles every decoded photo and restarts the pager. */
        private fun releaseLayers() {
            val current = layers
            layers = emptyList()
            for (bitmap in current) {
                try {
                    if (!bitmap.isRecycled) bitmap.recycle()
                } catch (error: Throwable) {
                    // A bitmap owned by a hardware / shared surface can refuse
                    // recycle(); never let that take the wallpaper down.
                    Log.w(TAG, "could not recycle a parallax photo", error)
                }
            }
            resetPosition()
            if (current.isNotEmpty()) {
                Log.i(TAG, "released ${current.size} photo bitmap(s)")
            }
        }

        /** Full-screen images never need more than the screen's longest side. */
        private fun maxLayerDimension(): Int {
            val metrics = appContext.resources.displayMetrics
            return max(metrics.widthPixels, metrics.heightPixels)
                .coerceIn(MIN_LAYER_DIMENSION, MAX_LAYER_DIMENSION)
        }
    }

    companion object {
        /** Log tag for every parallax lifecycle / sensor event. */
        private const val TAG = "WallflowParallax"

        /** Where [WallpaperModule] stores the re-encoded layers and their sources. */
        const val PREFS_NAME = "wallflow_parallax_wallpaper"

        /** `String`: a JSON array of absolute paths to the re-encoded layer JPEGs. */
        const val KEY_LAYERS = "layers"

        /** `String`: a JSON array of the original uris, the re-encode cache key. */
        const val KEY_SOURCES = "sources"

        /**
         * `String`: a JSON array of the app's wallpaper ids for the current 光栅
         * selection, in front-to-back order. The screen also keeps the same list
         * in AsyncStorage for its own restore; this native copy lets the
         * wallpaper process (and a cold boot without the app) see the chosen
         * stack alongside the copied layer files in [KEY_LAYERS].
         */
        const val KEY_SELECTION = "selection"

        /**
         * `Long`: when the system last bound this engine. Read by
         * [WallpaperModule]'s selection check when the OS refuses to report the
         * current wallpaper (`getWallpaperInfo` gated by `QUERY_WALLPAPER`).
         */
        const val KEY_ENGINE_BOUND_AT = "engine_bound_at"

        /**
         * `Long`: bumped whenever a photo's framing changes. The engine
         * listens to it and reloads its layer bitmaps, so an adjusted
         * composition reaches the gyroscope wallpaper without re-selecting it.
         */
        const val KEY_FRAMING_REVISION = "framing_revision"

        /** At most six images, as the 光栅 design specifies. */
        const val MAX_LAYERS = 6

        /** This app's parallax preferences, shared by the module and the engine. */
        fun prefs(context: Context): SharedPreferences =
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

        /**
         * Per-wallpaper framing saved from the preview: scale, x, y (x/y
         * in dp). The preview writes the same values through
         * WallpaperModule.saveWallpaperFraming; the parallax layers are
         * re-composed with them so the gyroscope wallpaper keeps the exact
         * composition the user adjusted.
         */
        const val FRAMING_PREFS = "wallflow_framing"

        fun saveFraming(context: Context, id: String, scale: Float, x: Float, y: Float) {
            if (id.isEmpty()) return
            context.getSharedPreferences(FRAMING_PREFS, Context.MODE_PRIVATE).edit()
                .putFloat(id + ".scale", scale)
                .putFloat(id + ".x", x)
                .putFloat(id + ".y", y)
                .commit()
            try {
                prefs(context).edit()
                    .putLong(KEY_FRAMING_REVISION, System.currentTimeMillis())
                    .commit()
            } catch (_: Throwable) {
            }
        }

        /** { scale, x, y } for [id], or null when the photo was never adjusted. */
        fun framingFor(context: Context, id: String): FloatArray? {
            if (id.isEmpty()) return null
            val prefs = context.getSharedPreferences(FRAMING_PREFS, Context.MODE_PRIVATE)
            if (!prefs.contains(id + ".scale")) return null
            val scale = prefs.getFloat(id + ".scale", 1f)
            val x = prefs.getFloat(id + ".x", 0f)
            val y = prefs.getFloat(id + ".y", 0f)
            if (!scale.isFinite() || scale <= 0f) return null
            return floatArrayOf(scale, x, y)
        }

        /** The stored layer paths, in front-to-back order (empty before the first set). */
        fun layerPaths(context: Context): List<String> =
            readArray(prefs(context).getString(KEY_LAYERS, ""))

        /** The original uris behind the current stack, the re-encode cache key. */
        fun storedSources(context: Context): List<String> =
            readArray(prefs(context).getString(KEY_SOURCES, ""))

        /** The app wallpaper ids of the chosen stack, in front-to-back order. */
        fun storedSelection(context: Context): List<String> =
            readArray(prefs(context).getString(KEY_SELECTION, ""))

        /** Serialises a list of paths / uris for ``SharedPreferences``. */
        fun encodeArray(values: List<String>): String = JSONArray(values).toString()

        // ------------------------------------------------------- selecting the engine

        /** The live-wallpaper component this app owns for the 光栅 engine. */
        fun component(context: Context): ComponentName =
            ComponentName(context, ParallaxWallpaperService::class.java)

        /**
         * Whether the system currently paints this engine.
         *
         * `WallpaperManager.getWallpaperInfo()` is authoritative whenever the OS
         * answers (a live wallpaper, be it ours or not, is definitive); only when
         * that read fails outright does the engine's own bind stamp
         * ([KEY_ENGINE_BOUND_AT]) stand in — the OEM build where `QUERY_WALLPAPER`
         * is declared but not honoured.
         */
        fun isSelected(context: Context): Boolean {
            val wanted = component(context)
            return try {
                val info = WallpaperManager.getInstance(context).wallpaperInfo
                val current = info?.component
                current != null &&
                    current.packageName == wanted.packageName &&
                    current.className == wanted.className
            } catch (error: Exception) {
                Log.w(TAG, "the OS would not report the current wallpaper", error)
                prefs(context).getLong(KEY_ENGINE_BOUND_AT, 0L) > 0L
            }
        }

        /**
         * Asks the OS to bind this engine **itself** — no system wallpaper picker,
         * no navigation, no `ACTION_CHANGE_LIVE_WALLPAPER`.
         *
         * `WallpaperManager.setWallpaperComponent(ComponentName)` is the hidden
         * API that can select a `WallpaperService` programmatically; it is looked
         * up reflectively ([LiveWallpaperBinder]). Returning `true` means the
         * platform accepted the call and the launcher paints the moving wallpaper
         * immediately.
         *
         * On most devices the direct bind is **impossible**: the hidden method is
         * blocked from non-SDK access and/or the platform enforces the
         * signature-only `SET_WALLPAPER_COMPONENT` permission, so the lookup or
         * invocation throws `NoSuchMethodException` / `SecurityException` /
         * `InvocationTargetException`. Those are **expected**: the currently set
         * wallpaper is kept, the failure is logged under `WallflowLive`, and the
         * caller falls back to the picker intent (interactive apply reports
         * `needsPick = true`). No Throwable can escape this method, so a broken
         * OEM implementation can never crash the apply path.
         */
        fun selectDirectly(context: Context): Boolean =
            LiveWallpaperBinder.bind(context, component(context))

        /**
         * Whether the hidden direct-bind method is reachable through reflection
         * on this device (`canBindLiveDirectly` exposes the same answer to JS).
         * `false` means the direct bind is impossible here and the system picker
         * is the only route; `true` still allows a `SecurityException` at invoke
         * time, which the apply path turns into `needsPick = true`.
         */
        fun canBindDirectly(context: Context): Boolean =
            LiveWallpaperBinder.canBindDirectly(context)

        /** A JSON string array as a list; malformed / empty storage is an empty list. */
        private fun readArray(raw: String?): List<String> {
            if (raw.isNullOrBlank()) return emptyList()
            return try {
                val array = JSONArray(raw)
                buildList(array.length()) {
                    for (index in 0 until array.length()) {
                        val value = array.optString(index, "").trim()
                        if (value.isNotEmpty()) add(value)
                    }
                }
            } catch (error: Exception) {
                Log.w(TAG, "could not read the stored parallax layer list", error)
                emptyList()
            }
        }

        // ----------------------------------------------------------------- tuning

        /** Redraws are coalesced to roughly one frame at 60 Hz. */
        private const val FRAME_INTERVAL_MS = 16L

        /** A position change below this (1/1000 of a photo) is not worth a redraw. */
        private const val DRAW_EPSILON_POSITION = 0.001f

        /**
         * Per-frame low-pass factor for the drawn position: each frame moves
         * `position` 10 % of the remaining distance toward the sensor target, so
         * a quick tilt glides over a few frames instead of jumping.
         */
        internal const val POSITION_SMOOTHING_ALPHA = 0.10f

        /** Per-sample low-pass factor for the raw gyroscope (smooth but responsive). */
        private const val GYRO_FILTER_ALPHA = 0.15f

        /** Filtered yaw below this (rad/s) is noise: the pager must not creep. */
        private const val GYRO_DEAD_ZONE_RAD_PER_SEC = 0.02f

        /** A gap longer than this (a stalled sensor) is treated as one frame. */
        private const val MAX_SAMPLE_STEP_SECONDS = 0.1f

        /** Constant pulled out of the per-sample gyro integration. */
        private const val PI_FLOAT = 3.1415927f
        private const val TWO_PI = 6.2831855f

        /** Degrees → radians, written out so the tuning stays a `const`. */
        private const val DEGREES_TO_RADIANS = 0.017453292f

        /** One photo per realistic wrist tilt: ~15° of lateral roll. */
        internal const val ANGLE_PER_PHOTO_DEGREES = 15f

        /** The resting dead zone: the first 1.5° of tilt does not move the photo. */
        internal const val TILT_DEAD_ZONE_DEGREES = 1.5f

        /**
         * The in-app preview's own mapping: derived from the live wallpaper's
         * [ANGLE_PER_PHOTO_DEGREES] so both advance the same amount for the
         * same wrist tilt.
         */
        internal const val PREVIEW_ANGLE_PER_PHOTO_DEGREES =
            ANGLE_PER_PHOTO_DEGREES

        /** The same tuning in radians, for the sensor fusion maths and preview. */
        internal const val ANGLE_PER_PHOTO_RADIANS =
            ANGLE_PER_PHOTO_DEGREES * DEGREES_TO_RADIANS
        internal const val PREVIEW_ANGLE_PER_PHOTO_RADIANS =
            PREVIEW_ANGLE_PER_PHOTO_DEGREES * DEGREES_TO_RADIANS
        internal const val TILT_DEAD_ZONE_RADIANS =
            TILT_DEAD_ZONE_DEGREES * DEGREES_TO_RADIANS

        /**
         * Lateral roll angle (radians) of the gravity vector. Shared with the
         * preview tilt module so the in-app preview and the live wallpaper use
         * the exact same tilt mapping.
         */
        internal fun gravityTilt(values: FloatArray): Float {
            val ax = values[0]
            val lateral = sqrt(values[1] * values[1] + values[2] * values[2])
            if (ax == 0f && lateral == 0f) return 0f
            return atan2(ax.toDouble(), lateral.toDouble()).toFloat()
        }

        /** Photos represented by a relative tilted angle (dead zone included). */
        internal fun photosForTilt(
            angle: Float,
            anglePerPhotoRadians: Float = ANGLE_PER_PHOTO_RADIANS
        ): Float {
            val magnitude = abs(angle)
            if (magnitude <= TILT_DEAD_ZONE_RADIANS) return 0f
            val photos = (magnitude - TILT_DEAD_ZONE_RADIANS) / anglePerPhotoRadians
            return if (angle < 0f) -photos else photos
        }

        /**
         * The preview's normalised progress: the same dead zone and loop wrap
         * as the engine, but [PREVIEW_ANGLE_PER_PHOTO_RADIANS] per photo so the
         * preview is 10 % less sensitive than the wallpaper it previews.
         */
        internal fun previewPhotosForTilt(angle: Float): Float =
            photosForTilt(angle, PREVIEW_ANGLE_PER_PHOTO_RADIANS)

        /**
         * How strongly each accelerometer sample pulls the integrated gyro angle
         * toward the absolute gravity angle. At the game sensor rate this is a
         * sub-second correction, fast enough to cancel drift, gentle enough that
         * the gyro still smooths the motion.
         */
        private const val GRAVITY_CORRECTION_ALPHA = 0.15f

        /**
         * The dissolve easing is the smoothstep `p*p*(3-2p)` (see
         * [easePageStep]): zero slope at both ends, so a photo eases in and out
         * instead of springing past it, and a peak slope of 1.5 keeps the ~15°
         * step moving. It is written into the draw call, so there is no tuning
         * constant and therefore nothing to configure.
         */

        /** How often the measured sensor rate is written to logcat. */
        private const val SENSOR_RATE_LOG_MS = 5_000L

        /** Decode bounds for a photo: enough for any phone, bounded for the heap. */
        private const val MIN_LAYER_DIMENSION = 1080
        private const val MAX_LAYER_DIMENSION = 2400

        /** Opaque black behind the photos, so a transparent source never shows through. */
        private const val BACKGROUND = 0xFF000000.toInt()

        /** Placeholder gradient: the app's night-blue palette. */
        private const val PLACEHOLDER_TOP = 0xFF0E1726.toInt()
        private const val PLACEHOLDER_BOTTOM = 0xFF1B2A44.toInt()
    }
}

/**
 * In-app tilt feed for the 光栅 preview screen.
 *
 * The live wallpaper owns its own sensor registration; a preview that is not
 * applied yet has no wallpaper surface, so this small React Native module
 * registers the accelerometer while the preview is mounted and emits the
 * normalised pager position using the engine's mapping, with the preview's
 * 10 % less sensitive step:
 *
 *  - the gravity roll angle comes from [ParallaxWallpaperService.gravityTilt];
 *  - [ParallaxWallpaperService.previewPhotosForTilt] applies the service's
 *    1.5° dead zone and the preview's 16.5°-per-photo step (10 % wider than the
 *    engine's 15°, so the preview is slightly less sensitive than the wallpaper);
 *  - the position wraps in `[0, count)`, so the screen's cross-fade loops just
 *    like the wallpaper.
 *
 * The event is `WallflowParallaxTilt` with `{ progress: number }`, throttled to
 * roughly 30 Hz ([TILT_EMIT_INTERVAL_MS]). `start` captures the resting angle
 * as the baseline, so mounting the preview never jumps off the first photo.
 * Every callback degrades to "no tilt" instead of throwing into the UI: a
 * device without an accelerometer simply leaves the preview on its first photo.
 */
class ParallaxTiltModule(private val context: ReactApplicationContext) :
    ReactContextBaseJavaModule(context) {

    private val handler = Handler(Looper.getMainLooper())

    private val sensorManager: SensorManager? = try {
        context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager
    } catch (error: Throwable) {
        Log.w(TAG, "no SensorManager; the preview stays on its first photo", error)
        null
    }

    private var listening = false
    private var layerCount = 0
    private var baseAngle = Float.NaN
    private var position = 0f
    private var lastEmitAt = 0L

    private val listener = object : SensorEventListener {
        override fun onSensorChanged(event: SensorEvent) {
            if (!listening || event.sensor.type != Sensor.TYPE_ACCELEROMETER) return
            try {
                val angle = ParallaxWallpaperService.gravityTilt(event.values)
                if (baseAngle.isNaN()) baseAngle = angle
                val relative = angle - baseAngle
                var next = ParallaxWallpaperService.previewPhotosForTilt(relative) %
                    layerCount.toFloat()
                if (next < 0f) next += layerCount
                // Same per-sample smoothing the wallpaper service applies, so a
                // preview and the live wallpaper answer a tilt identically.
                val countF = layerCount.toFloat()
                var delta = next - position
                if (delta > countF / 2f) delta -= countF
                if (delta < -countF / 2f) delta += countF
                position = (position + delta * ParallaxWallpaperService.POSITION_SMOOTHING_ALPHA) % countF
                if (position < 0f) position += countF
                val now = SystemClock.elapsedRealtime()
                if (now - lastEmitAt >= TILT_EMIT_INTERVAL_MS) {
                    lastEmitAt = now
                    emitTilt(position)
                }
            } catch (error: Throwable) {
                Log.w(TAG, "tilt sample failed; keeping the last position", error)
            }
        }

        override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
    }

    override fun getName() = "ParallaxTiltModule"

    /** Begin emitting tilt samples for a preview of [count] photos. */
    @ReactMethod
    fun start(count: Int, promise: Promise) {
        handler.post {
            val started = try {
                startLocked(count)
            } catch (error: Throwable) {
                Log.w(TAG, "could not register the preview accelerometer", error)
                false
            }
            try {
                promise.resolve(started)
            } catch (error: Throwable) {
                Log.w(TAG, "could not settle the tilt start", error)
            }
        }
    }

    /** Stop the preview accelerometer; the event stream ends. */
    @ReactMethod
    fun stop(promise: Promise) {
        handler.post {
            try {
                stopLocked()
            } catch (error: Throwable) {
                Log.w(TAG, "could not unregister the preview accelerometer", error)
            }
            try {
                promise.resolve(true)
            } catch (error: Throwable) {
                Log.w(TAG, "could not settle the tilt stop", error)
            }
        }
    }

    /** A reload tears the runtime down without a JS unmount: stop the sensor. */
    override fun invalidate() {
        handler.post {
            try {
                stopLocked()
            } catch (error: Throwable) {
                Log.w(TAG, "could not stop the preview accelerometer on invalidate", error)
            }
        }
        try {
            super.invalidate()
        } catch (error: Throwable) {
            Log.w(TAG, "module invalidate failed", error)
        }
    }

    private fun startLocked(count: Int): Boolean {
        stopLocked()
        val manager = sensorManager ?: return false
        val accelerometer = try {
            manager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
        } catch (error: Throwable) {
            Log.w(TAG, "could not query the accelerometer", error)
            null
        }
        if (accelerometer == null) {
            Log.w(TAG, "no accelerometer; the preview stays on its first photo")
            return false
        }
        val registered = try {
            manager.registerListener(
                listener,
                accelerometer,
                SensorManager.SENSOR_DELAY_GAME,
                handler
            )
        } catch (error: Throwable) {
            Log.w(TAG, "accelerometer registration threw", error)
            false
        }
        if (!registered) {
            Log.w(TAG, "the accelerometer refused registration")
            return false
        }

        layerCount = count.coerceIn(1, ParallaxWallpaperService.MAX_LAYERS)
        baseAngle = Float.NaN
        position = 0f
        lastEmitAt = 0L
        listening = true
        emitTilt(0f)
        return true
    }

    private fun stopLocked() {
        if (listening) {
            listening = false
            try {
                sensorManager?.unregisterListener(listener)
            } catch (error: Throwable) {
                Log.w(TAG, "could not unregister the preview accelerometer", error)
            }
        }
        listening = false
        layerCount = 0
        baseAngle = Float.NaN
        position = 0f
        lastEmitAt = 0L
    }

    private fun emitTilt(progress: Float) {
        try {
            if (!context.hasActiveReactInstance()) return
            val payload = Arguments.createMap().apply {
                putDouble("progress", progress.toDouble())
            }
            context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                ?.emit(EVENT_PARALLAX_TILT, payload)
        } catch (error: Throwable) {
            // A reload can tear the emitter down between the check and the emit.
            Log.w(TAG, "could not emit $EVENT_PARALLAX_TILT", error)
        }
    }

    companion object {
        private const val TAG = "WallflowParallaxTilt"

        /** Contract with `PARALLAX_TILT_EVENT` in `src/native/parallax.ts`. */
        const val EVENT_PARALLAX_TILT = "WallflowParallaxTilt"

        /** ~30 Hz, close enough to the sensor stream without flooding the bridge. */
        private const val TILT_EMIT_INTERVAL_MS = 33L
    }
}

/**
 * The image sources a wallpaper layer can come from — the same URI shapes the
 * still writer accepts, minus the network: [WallpaperModule] downloads a
 * `http(s)` source once while storing, and the engine only ever reads private
 * files.
 *
 * Kept next to the engine (and `internal`) so [WallpaperModule] can validate a
 * stack with exactly the decoder the wallpaper will use. Both entry points need
 * the identical set of accepted shapes, otherwise a source that validates would
 * fail to paint (or the other way round).
 */
internal object ParallaxSources {

    /** `file:///android_asset/...` — a bundled asset addressed through a file uri. */
    private const val ASSET_PATH_PREFIX = "/android_asset/"

    /**
     * Decodes [source] with both sides at most [maxDimension], downsampled
     * while reading (never decoded at full size first) and scaled exactly once
     * afterwards if the sampled bitmap is still over the limit.
     *
     * `RGB_565` is deliberate: up to six full-screen photos are held at the same
     * time, and a wallpaper is opaque, so the halves-the-heap config costs
     * nothing visible.
     */
    fun decode(context: Context, source: String, maxDimension: Int): Bitmap {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        open(context, source).use { BitmapFactory.decodeStream(it, null, bounds) }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
            throw IOException("不是受支持的图片：${source.take(120)}")
        }

        val options = BitmapFactory.Options().apply {
            inSampleSize = sampleSize(bounds.outWidth, bounds.outHeight, maxDimension)
            inPreferredConfig = Bitmap.Config.RGB_565
        }
        val decoded = open(context, source).use {
            BitmapFactory.decodeStream(it, null, options)
        } ?: throw IOException("图片无法解码：${source.take(120)}")

        if (maxDimension <= 0) return decoded
        val longest = max(decoded.width, decoded.height)
        if (longest <= maxDimension) return decoded

        val ratio = maxDimension.toDouble() / longest
        val width = (decoded.width * ratio).roundToInt().coerceAtLeast(1)
        val height = (decoded.height * ratio).roundToInt().coerceAtLeast(1)
        val scaled = Bitmap.createScaledBitmap(decoded, width, height, true)
        if (scaled !== decoded) decoded.recycle()
        return scaled
    }

    /**
     * Opens [source] as a stream. Supported shapes, in the order checked:
     *
     *  - `content://` / `android.resource://` — the photo picker / providers;
     *  - `file://` — a real file, or `/android_asset/...` inside the APK;
     *  - `asset:/...`, `assets://...`, `assets/...` — bundled assets;
     *  - a plain path — an absolute file;
     *  - a drawable resource name — what `Image.resolveAssetSource` returns for
     *    a bundled image in a release build.
     *
     * Throws [IOException] with a readable reason when none of them resolves.
     */
    fun open(context: Context, source: String): InputStream {
        val trimmed = source.trim()
        if (trimmed.isEmpty()) throw IOException("图片地址为空")

        return when {
            trimmed.startsWith("content://") || trimmed.startsWith("android.resource://") -> {
                val uri = Uri.parse(trimmed)
                context.contentResolver.openInputStream(uri)
                    ?: throw IOException("ContentResolver 没有返回数据流：${trimmed.take(120)}")
            }
            trimmed.startsWith("file://") -> {
                val path = Uri.parse(trimmed).path
                    ?: throw IOException("uri 没有文件路径：${trimmed.take(120)}")
                if (path.startsWith(ASSET_PATH_PREFIX)) {
                    context.assets.open(path.removePrefix(ASSET_PATH_PREFIX))
                } else {
                    val file = File(path)
                    if (!file.isFile) throw IOException("文件不存在：${file.absolutePath}")
                    FileInputStream(file)
                }
            }
            trimmed.startsWith("asset:") || trimmed.startsWith("assets://") ||
                trimmed.startsWith("assets/") || trimmed.startsWith(ASSET_PATH_PREFIX) -> {
                val path = normalizeAssetPath(trimmed)
                if (path.isEmpty()) throw IOException("资源路径为空")
                try {
                    context.assets.open(path)
                } catch (error: Exception) {
                    throw IOException("assets 中找不到 ${path.take(120)}", error)
                }
            }
            else -> {
                val file = File(trimmed)
                if (file.isFile) {
                    FileInputStream(file)
                } else {
                    val identifier = drawableId(context, trimmed)
                    if (identifier == 0) {
                        throw IOException("既不是存在的文件，也不是可用的 drawable 资源：${trimmed.take(120)}")
                    }
                    try {
                        context.resources.openRawResource(identifier)
                    } catch (error: Exception) {
                        throw IOException("drawable 资源无法读取：${trimmed.take(120)}", error)
                    }
                }
            }
        }
    }

    /**
     * A power-of-two `inSampleSize` that never decodes more than roughly twice
     * [maxDimension] on the long side; a final exact scale in [decode] removes
     * the remainder. `BitmapFactory` only accepts powers of two.
     */
    fun sampleSize(width: Int, height: Int, maxDimension: Int): Int {
        if (maxDimension <= 0 || width <= 0 || height <= 0) return 1
        val longest = max(width, height)
        var sample = 1
        while (longest / (sample * 2) >= maxDimension) sample *= 2
        return sample
    }

    /** Strips the asset prefix / query a bundled-asset uri can carry. */
    private fun normalizeAssetPath(source: String): String {
        var path = when {
            source.startsWith("asset://") -> source.removePrefix("asset://")
            source.startsWith("asset:/") -> source.removePrefix("asset:/")
            source.startsWith("asset:") -> source.removePrefix("asset:")
            source.startsWith("assets://") -> source.removePrefix("assets://")
            source.startsWith(ASSET_PATH_PREFIX) -> source.removePrefix(ASSET_PATH_PREFIX)
            else -> source
        }
        path = path.substringBefore('?').substringBefore('#').trimStart('/')
        if (path.startsWith("android_asset/")) path = path.removePrefix("android_asset/")
        return path
    }

    /**
     * The drawable id for a resource name React Native could have bundled:
     * `wallpapers/wp00.jpg` -> `wallpapers_wp00`, plus the bare `wp00`.
     */
    private fun drawableId(context: Context, source: String): Int {
        val clean = source.substringBefore('?').substringBefore('#').trim('/', ' ')
        if (clean.isEmpty()) return 0
        val withoutExtension = clean.replace(Regex("\\.[^/]+$"), "")
        val candidates = listOf(withoutExtension, withoutExtension.substringAfterLast('/'))
        for (candidate in candidates) {
            val name = candidate.lowercase()
                .replace('/', '_')
                .replace(Regex("[^a-z0-9_]"), "")
            if (name.isEmpty()) continue
            val identifier = context.resources.getIdentifier(name, "drawable", context.packageName)
            if (identifier != 0) return identifier
        }
        return 0
    }
}
