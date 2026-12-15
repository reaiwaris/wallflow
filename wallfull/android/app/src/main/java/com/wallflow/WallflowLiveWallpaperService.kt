package com.wallflow

import android.content.Context
import android.content.SharedPreferences
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Shader
import android.media.MediaPlayer
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.service.wallpaper.WallpaperService
import android.util.Log
import android.view.Surface
import android.view.SurfaceHolder
import java.io.File
import kotlin.math.max

/**
 * The real moving wallpaper: an `android.service.wallpaper.WallpaperService`
 * the user selects through [android.app.WallpaperManager.ACTION_CHANGE_LIVE_WALLPAPER].
 *
 * Why a service and not `WallpaperManager.setBitmap`
 * -------------------------------------------------
 * `setBitmap` writes a still image; the system composites it once and it can
 * never move again. Android's only public API for a wallpaper that redraws
 * every frame is this service: the system asks it for a `Surface`, and whatever
 * it paints into that surface (or hands to a video decoder) is what the home
 * screen shows. That is why the app writes its still frame with
 * [WallpaperModule.setWallpaper] and its clip here.
 *
 * How the clip gets here
 * ----------------------
 * [WallpaperModule.setLiveWallpaper] stores the clip, the still photo it falls
 * back to and a poster frame extracted from the clip itself in the
 * [PREFS_NAME] `SharedPreferences` ([KEY_CLIP] / [KEY_STILL] / [KEY_POSTER]);
 * [WallpaperModule.setLiveWallpaperVideo] is the clip-only form. The engine reads
 * them in `onCreate` / `onVisibilityChanged` through [prefs], so selecting the
 * live wallpaper entry and setting a new clip are the only two actions involved —
 * no intent extras, no bound service.
 *
 * Playback and the fallback frame
 * -------------------------------
 * The engine paints the fallback frame with a `Canvas` (centre-crop through
 * [CoverGeometry], exactly like the still writer) into the freshly created
 * surface, so the wallpaper is never black while the decoder starts: the still
 * the app stored for this wallpaper first ([KEY_STILL]), then the clip's poster
 * frame ([KEY_POSTER]) when there is no still. It then creates a muted, looping
 * [MediaPlayer] and calls `setSurface(surfaceHolder.surface)` **before**
 * `prepareAsync` (the order `VideoView` uses), with
 * [MediaPlayer.VIDEO_SCALING_MODE_SCALE_TO_FIT_WITH_CROPPING], which is the
 * platform's own centre-crop for video — the same geometry the preview computes,
 * so the clip is scaled uniformly and cropped on the overlong axis, never
 * stretched. The first decoded frame simply replaces the painted poster in the
 * surface's buffer queue.
 *
 * A missing clip is an expected state, not an error: the preference can point at
 * a file a cleanup deleted, or at a `content://` grant the provider revoked while
 * the wallpaper stayed selected. [VideoEngine.maybeStartPlayback] checks the clip
 * before creating a player and keeps painting the fallback frame, so the home
 * screen shows the user's still instead of a black surface. The same fallback is
 * painted when the clip is unreadable or undecodable.
 *
 * Binder note: once the player owns the surface the engine must not lock it as
 * a Canvas again — the two would be producers of the same buffer queue. Every
 * lock is therefore guarded by [VideoEngine.player] being null and wrapped in
 * `try/catch`, so a losing race degrades to "keeps the last frame" instead of
 * crashing the wallpaper process.
 */
class WallflowLiveWallpaperService : WallpaperService() {

    /**
     * Service-level creation, before the first engine exists.
     *
     * Every step of this service's life is logged under [LIVE_TAG]
     * (`WallflowLive`), so a user (or a bug report) can confirm from logcat that
     * the wallpaper really is bound and running, and exactly how far it got:
     * service created → engine created → surface created → video visible →
     * player prepared → first frame rendered. A live wallpaper that silently
     * does not play is otherwise indistinguishable from one that was never
     * selected.
     */
    override fun onCreate() {
        super.onCreate()
        Log.i(LIVE_TAG, "service onCreate")
    }

    override fun onCreateEngine(): Engine {
        Log.i(LIVE_TAG, "service onCreateEngine")
        return VideoEngine()
    }

    override fun onDestroy() {
        Log.i(LIVE_TAG, "service onDestroy")
        super.onDestroy()
    }

    /**
     * One engine per wallpaper surface. The system creates it when the
     * wallpaper becomes visible and destroys it when the user picks another
     * wallpaper; everything expensive (the player, the poster bitmap, the
     * preference listener) is owned here so [onDestroy] can release it.
     */
    private inner class VideoEngine : Engine(), SharedPreferences.OnSharedPreferenceChangeListener {

        private val appContext: Context = this@WallflowLiveWallpaperService

        /** Lazily opened: a prefs failure must not crash the engine constructor. */
        private val preferences by lazy { prefs(appContext) }

        /** Every engine callback and every surface touch happens on this thread. */
        private val mainThread = Handler(Looper.getMainLooper())

        /** The surface holder currently handed to us, null while it is destroyed. */
        private var surfaceHolder: SurfaceHolder? = null

        /** The video sink, or null when the poster is the only thing on screen. */
        private var player: MediaPlayer? = null

        /** The frame painted while the decoder starts, and when the clip is gone. */
        private var fallback: Bitmap? = null

        /** Which file [fallback] was decoded from, so a change re-decodes it. */
        private var fallbackSource: String = ""

        /** Whether the launcher currently shows the wallpaper. */
        private var visible = false

        /** Guards every callback fired after [onDestroy]. */
        private var destroyed = false

        /**
         * The clip the engine is currently trying to play. Kept so a preference
         * write with an unchanged value does not restart playback (the write can
         * also come from the app's own picker flow, twice).
         */
        private var appliedClip: String = ""

        /** Cover paint for the fallback frame; no filtering artefacts on a still. */
        private val posterPaint = Paint(Paint.FILTER_BITMAP_FLAG)

        init {
            // Engine creation is the service's onCreate for this surface: read
            // the clip the app stored, then keep listening for a newer one.
            try {
                appliedClip = clipPath()
                Log.i(
                    LIVE_TAG,
                    "engine created: clip=${appliedClip.ifEmpty { "none" }} " +
                        "still=${still(appContext).ifEmpty { "none" }}"
                )
                // Evidence for `WallpaperModule.setLiveWallpaper` / `liveWallpaperState`:
                // the system bound this engine, i.e. this app's live wallpaper is the
                // selected one (or just became it). Persisted because the OS refuses to
                // report the current wallpaper to apps that do not hold
                // QUERY_WALLPAPER, which this build declares but not every OEM honours.
                recordEngineBound()
                preferences.registerOnSharedPreferenceChangeListener(this)
            } catch (error: Throwable) {
                // A broken prefs backend still leaves the placeholder frame usable.
                Log.e(TAG, "engine initialisation degraded to the fallback frame", error)
                WallflowCrashLog.record(appContext, error, "WallflowLiveWallpaperService.init")
            }
        }

        /**
         * Runs one engine callback and degrades to the painted fallback frame
         * when anything throws.
         *
         * A live wallpaper runs in a system-managed process: an uncaught
         * exception is a wallpaper 闪退 and can take the whole app with it. The
         * recovered path releases the decoder and repaints the still, so the
         * user keeps a valid wallpaper instead of a black surface.
         */
        private fun guarded(where: String, block: () -> Unit) {
            try {
                block()
            } catch (error: Throwable) {
                Log.e(TAG, "$where failed; degrading to the still frame", error)
                WallflowCrashLog.record(
                    appContext,
                    error,
                    "WallflowLiveWallpaperService.$where"
                )
                logFallback("$where failed", error)
                degradeToStatic()
            }
        }

        /**
         * The quiet status path for "the moving wallpaper is showing the still":
         * one warning under the `WallflowLive` tag with the concrete reason.
         * Nothing is shown to the user — the launcher only ever has the frame —
         * but `adb logcat -s WallflowLive` now says exactly why playback did
         * not take over (missing clip, unreadable clip, player / prepare error,
         * surface gone, ...), instead of leaving a static frame unexplained.
         */
        private fun logFallback(reason: String, error: Throwable? = null) {
            if (error != null) {
                Log.w(LIVE_TAG, "falling back to the still frame: $reason", error)
            } else {
                Log.w(LIVE_TAG, "falling back to the still frame: $reason")
            }
        }

        /** Release the decoder (if any) and repaint the static fallback frame. */
        private fun degradeToStatic() {
            // MediaPlayer listeners run on a decoder thread, while the surface
            // work (drawStill / fallback bitmaps) belongs to the engine's main
            // thread. Hop over so a bitmap is never recycled under a paint.
            if (Looper.myLooper() != Looper.getMainLooper()) {
                mainThread.post { degradeToStatic() }
                return
            }
            try {
                stopPlayback("engine callback failed")
            } catch (error: Throwable) {
                Log.w(TAG, "could not stop playback while degrading", error)
            }
            try {
                drawStill()
            } catch (error: Throwable) {
                // drawStill already keeps the last frame on every failure.
                Log.w(TAG, "could not paint the fallback frame", error)
            }
        }

        /** Stamp "the system bound this engine" for the app's selection check. */
        private fun recordEngineBound() {
            try {
                val boundAt = System.currentTimeMillis()
                preferences.edit()
                    .putLong(KEY_ENGINE_BOUND_AT, boundAt)
                    .apply()
                Log.i(LIVE_TAG, "engine bound at $boundAt")
            } catch (error: Throwable) {
                Log.w(TAG, "could not record the engine bind", error)
            }
        }

        // ---------------------------------------------------------------- surface

        override fun onSurfaceCreated(holder: SurfaceHolder) {
            guarded("onSurfaceCreated") {
                val previous = surfaceHolder
                surfaceHolder = holder
                Log.i(LIVE_TAG, "onSurfaceCreated")
                // A re-created buffer queue under a live decoder (some OEM services do
                // this without a destroy first) would leave the player drawing into a
                // dead surface: release it and let the call below start it again on the
                // surface we were just handed.
                if (player != null &&
                    (previous == null || previous.surface !== holder.surface)
                ) {
                    stopPlayback("surface re-created")
                }
                // A brand new buffer is empty. Paint the still before the decoder is
                // attached, so the user sees the photo (not black) for the fraction
                // of a second the player needs to present its first frame.
                drawStill()
                maybeStartPlayback()
            }
        }

        override fun onSurfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
            guarded("onSurfaceChanged") {
                surfaceHolder = holder
                Log.i(LIVE_TAG, "onSurfaceChanged ${width}x$height format=$format")
                // A resize / rotation hands us a new, empty buffer. Only repaint
                // while no decoder owns the surface (see the class comment).
                if (player == null) {
                    drawStill()
                    // The surface can be laid out after visibility was already
                    // reported (or after an earlier attempt failed). Try the
                    // player again here so a live wallpaper that was just
                    // confirmed never stays on the still merely because the
                    // visibility callback arrived before the surface existed.
                    maybeStartPlayback()
                }
            }
        }

        override fun onSurfaceDestroyed(holder: SurfaceHolder) {
            Log.i(LIVE_TAG, "onSurfaceDestroyed")
            // Never hand a dead surface to a decoder, even if cleanup throws.
            surfaceHolder = null
            guarded("onSurfaceDestroyed") {
                stopPlayback("surface destroyed")
            }
        }

        override fun onVisibilityChanged(visible: Boolean) {
            guarded("onVisibilityChanged") {
                Log.i(LIVE_TAG, "onVisibilityChanged visible=$visible")
                this@VideoEngine.visible = visible
                if (visible) {
                    // The surface may have been kept while hidden; the player was
                    // released there to stop decoding in the background.
                    maybeStartPlayback()
                } else {
                    stopPlayback("wallpaper hidden")
                }
            }
        }

        override fun onDestroy() {
            Log.i(LIVE_TAG, "engine onDestroy")
            destroyed = true
            try {
                mainThread.removeCallbacksAndMessages(null)
                stopPlayback("engine destroyed")
                preferences.unregisterOnSharedPreferenceChangeListener(this)
                fallback?.let { frame ->
                    try {
                        if (!frame.isRecycled) frame.recycle()
                    } catch (error: Throwable) {
                        Log.w(TAG, "could not recycle the fallback frame", error)
                    }
                }
                fallback = null
                fallbackSource = ""
            } catch (error: Throwable) {
                Log.e(TAG, "engine cleanup failed", error)
                WallflowCrashLog.record(
                    appContext,
                    error,
                    "WallflowLiveWallpaperService.onDestroy"
                )
            } finally {
                try {
                    super.onDestroy()
                } catch (error: Throwable) {
                    Log.w(TAG, "Engine.onDestroy failed", error)
                }
            }
        }

        // -------------------------------------------------------------- playback

        /**
         * Creates and prepares the player for the clip saved in preferences.
         *
         * Called from every event that can make playback possible (surface
         * created, wallpaper visible, clip changed) and idempotent: an existing
         * player, a hidden wallpaper or a missing surface are all no-ops.
         *
         * The player is created with the wallpaper surface already attached —
         * `MediaPlayer.setSurface(surfaceHolder.surface)` before `prepareAsync`,
         * the order `VideoView` itself uses — and is put in looping, muted,
         * centre-crop mode in the same block:
         *
         *  - [MediaPlayer.VIDEO_SCALING_MODE_SCALE_TO_FIT_WITH_CROPPING] is the
         *    platform's uniform scale + centre crop. It is the only scaling mode
         *    this engine ever sets, so a clip is **never stretched**: the frame
         *    keeps its aspect and the overlong axis is cropped, exactly like the
         *    preview's `object-fit: cover`.
         *  - `isLooping = true` repeats the clip forever; the completion listener
         *    below is the belt-and-braces path for an OEM decoder that ends the
         *    stream anyway.
         *
         * The surface is attached only after [drawStill] painted the fallback
         * frame into that buffer (see [onSurfaceCreated]), so the first thing the
         * launcher shows is the still, not black, until the decoder's first frame
         * replaces it.
         *
         * A clip that is missing or unreadable is handled here, before a player
         * exists: the fallback frame (the still) is painted and playback is
         * skipped, so the wallpaper shows the user's photo instead of a black
         * surface or a released player.
         */
        private fun maybeStartPlayback() {
            if (destroyed || !visible) return
            val holder = surfaceHolder ?: return
            if (player != null) return

            // `getSurface()` is a platform type but can be null on a broken OEM
            // service; an invalid surface must not be handed to a decoder.
            val target: Surface? = holder.surface
            if (target == null || !target.isValid) {
                Log.w(TAG, "wallpaper surface is not valid yet; keeping the still frame")
                logFallback("the wallpaper surface is not valid yet")
                return
            }

            val clip = clipPath()
            if (clip.isBlank()) {
                Log.i(LIVE_TAG, "no clip saved; showing the still frame only")
                logFallback("no clip is stored in wallflow_live_wallpaper (KEY_CLIP is empty)")
                // The surface may be new (a re-created buffer after the clip was
                // cleared): paint the still into it instead of leaving it black.
                drawStill()
                return
            }
            if (!clipIsReadable(clip)) {
                Log.w(TAG, "the saved clip is gone or unreadable; keeping the still: $clip")
                logFallback("the stored clip is gone or unreadable: $clip")
                drawStill()
                return
            }
            appliedClip = clip
            Log.i(LIVE_TAG, "player preparing: clip=$clip")

            // The clip is never stretched. The player crops, and the aspect is
            // logged because "the video looks stretched" is diagnosable from it: a
            // clip that reports no aspect (0) is the one case that can letterbox
            // instead of crop, and that is the retriever's limitation, not a
            // different geometry.
            try {
                Log.i(
                    TAG,
                    "live clip aspect=${CoverGeometry.aspectOf(appContext, clipUri(clip))} clip=$clip"
                )
            } catch (error: Throwable) {
                // A metadata retriever that dies on this codec must not stop playback.
                Log.w(TAG, "could not read the live clip aspect: $clip", error)
            }

            val created = try {
                MediaPlayer()
            } catch (error: Throwable) {
                // "Too many MediaPlayer instances" on a broken OEM build, or an
                // OOM while allocating the decoder: keep the poster rather than
                // taking the wallpaper process down.
                Log.e(TAG, "could not create a player for the live clip: $clip", error)
                WallflowCrashLog.record(appContext, error, "WallflowLiveWallpaperService.createPlayer")
                logFallback("could not create a MediaPlayer for the clip: $clip", error)
                drawStill()
                return
            }
            player = created
            try {
                // (b) The decoder draws straight into the wallpaper's buffer
                // queue; there is no intermediate SurfaceView in a live wallpaper.
                created.setSurface(target)
                // (d) Loop forever: a wallpaper is not a video that ends.
                created.isLooping = true
                // Silent: a wallpaper must never make the device play sound.
                created.setVolume(0f, 0f)
                // (c) Uniform scale, centre crop — never stretched. Set before
                // prepare so the first decoded frame is already cropped; some OEM
                // decoders ignore the early call, so it is repeated in onPrepared.
                created.setVideoScalingMode(
                    MediaPlayer.VIDEO_SCALING_MODE_SCALE_TO_FIT_WITH_CROPPING
                )
                created.setDataSourceOf(clip)
            } catch (error: Throwable) {
                // Includes IOException, SecurityException for a revoked
                // content:// grant, and IllegalStateException for a bad source.
                Log.e(TAG, "could not open the live clip: $clip", error)
                logFallback("could not open the clip (setDataSource failed): $clip", error)
                stopPlayback("clip could not be opened")
                drawStill()
                return
            }

            created.setOnPreparedListener { prepared ->
                try {
                    if (player !== prepared || destroyed || !visible) return@setOnPreparedListener
                    // The surface is already attached; a destroyed / re-created one
                    // between prepare and this callback is the one case worth checking.
                    val preparedHolder = surfaceHolder ?: return@setOnPreparedListener
                    val preparedSurface = preparedHolder.surface
                    if (preparedSurface == null || !preparedSurface.isValid) {
                        Log.w(TAG, "the wallpaper surface went away before the first frame")
                        logFallback("the wallpaper surface went away before the first frame")
                        stopPlayback("surface went away")
                        degradeToStatic()
                        return@setOnPreparedListener
                    }
                    try {
                        Log.i(
                            LIVE_TAG,
                            "player prepared: video=${prepared.videoWidth}x${prepared.videoHeight} " +
                                "duration=${prepared.duration}ms surface=${surfaceSize()}"
                        )
                        // Re-attaching after prepare is harmless and covers the OEM
                        // decoders that only take the surface once the track is known.
                        prepared.setSurface(preparedSurface)
                        // Documented as safe once prepared; some OEM decoders ignore
                        // the pre-prepare call, so it is repeated here.
                        prepared.setVideoScalingMode(
                            MediaPlayer.VIDEO_SCALING_MODE_SCALE_TO_FIT_WITH_CROPPING
                        )
                        prepared.start()
                        Log.i(LIVE_TAG, "player started")
                        // `crop=cover`: the decoder scales uniformly and crops the
                        // overlong axis (SCALE_TO_FIT_WITH_CROPPING), so the numbers
                        // below are the proof that the frame is never stretched.
                        Log.i(
                            TAG,
                            "live clip playing: $clip video=${prepared.videoWidth}x" +
                                "${prepared.videoHeight} surface=${surfaceSize()} crop=cover"
                        )
                    } catch (error: Throwable) {
                        Log.e(TAG, "could not start the live clip: $clip", error)
                        logFallback("could not start the clip: $clip", error)
                        stopPlayback("clip could not be started")
                        degradeToStatic()
                    }
                } catch (error: Throwable) {
                    // onPrepared runs on a decoder thread: an escaping exception
                    // would kill the process, so degrade to the static frame.
                    Log.e(TAG, "onPrepared failed; keeping the still frame", error)
                    WallflowCrashLog.record(
                        appContext,
                        error,
                        "WallflowLiveWallpaperService.onPrepared"
                    )
                    logFallback("onPrepared failed", error)
                    degradeToStatic()
                }
            }

            created.setOnInfoListener { infoPlayer, what, extra ->
                try {
                    if (infoPlayer === player &&
                        what == MediaPlayer.MEDIA_INFO_VIDEO_RENDERING_START
                    ) {
                        // From here on the decoder owns what the launcher shows.
                        Log.i(TAG, "first video frame rendered (extra=$extra)")
                        Log.i(LIVE_TAG, "first video frame rendered")
                    }
                } catch (error: Throwable) {
                    Log.w(TAG, "video info callback failed", error)
                }
                false
            }

            created.setOnErrorListener { failed, what, extra ->
                try {
                    // A decoder error is terminal for this player. Release it and
                    // leave the poster on screen; the next visibility / surface
                    // event retries from scratch.
                    Log.e(TAG, "live clip failed (what=$what extra=$extra): $clip")
                    if (failed === player) {
                        logFallback("MediaPlayer error (what=$what extra=$extra): $clip")
                        stopPlayback("clip playback error")
                        degradeToStatic()
                    }
                } catch (error: Throwable) {
                    Log.e(TAG, "video error callback failed", error)
                    WallflowCrashLog.record(
                        appContext,
                        error,
                        "WallflowLiveWallpaperService.onError"
                    )
                }
                true
            }

            created.setOnCompletionListener { finished ->
                try {
                    // isLooping should prevent this; an OEM decoder that still ends
                    // the stream must not leave a frozen frame behind.
                    if (finished === player) {
                        try {
                            finished.start()
                        } catch (error: Throwable) {
                            Log.w(TAG, "could not restart the live clip", error)
                        }
                    }
                } catch (error: Throwable) {
                    Log.w(TAG, "video completion callback failed", error)
                }
            }

            try {
                // The surface may have gone away between setSurface() and now (a
                // rotation, the launcher hiding the wallpaper, or an OEM that
                // re-creates the buffer queue). Preparing on a dead surface is a
                // common MediaPlayer crash, so re-check before prepareAsync().
                val liveSurface = surfaceHolder?.surface
                if (liveSurface == null || !liveSurface.isValid || player !== created) {
                    Log.w(TAG, "the wallpaper surface went away before prepare")
                    logFallback("the wallpaper surface went away before prepare")
                    stopPlayback("surface went away before prepare")
                    drawStill()
                    return
                }
                created.prepareAsync()
            } catch (error: Throwable) {
                Log.e(TAG, "could not prepare the live clip: $clip", error)
                logFallback("could not prepare the clip: $clip", error)
                stopPlayback("clip could not be prepared")
                drawStill()
            }
        }

        /**
         * Detaches the surface and releases the player. Safe to call twice and
         * from every callback; the player is nulled *before* release, so the
         * listeners above cannot reach a released instance.
         */
        private fun stopPlayback(reason: String) {
            val current = player ?: return
            player = null
            try {
                current.setOnPreparedListener(null)
                current.setOnInfoListener(null)
                current.setOnErrorListener(null)
                current.setOnCompletionListener(null)
                if (current.isPlaying) current.pause()
            } catch (error: Throwable) {
                Log.w(TAG, "could not pause the live clip ($reason)", error)
            }
            try {
                // Detach before release: some decoders keep the buffer queue
                // alive until the surface is cleared.
                current.setSurface(null)
            } catch (error: Throwable) {
                Log.w(TAG, "could not detach the surface ($reason)", error)
            }
            try {
                current.release()
            } catch (error: Throwable) {
                Log.w(TAG, "could not release the live clip ($reason)", error)
            }
            Log.i(TAG, "live clip stopped: $reason")
            Log.i(LIVE_TAG, "player released: $reason")
        }

        /** `MediaPlayer.setDataSource` for the URI shapes the picker can hand us. */
        private fun MediaPlayer.setDataSourceOf(clip: String) {
            when {
                clip.startsWith("content://") || clip.startsWith("android.resource://") ->
                    setDataSource(appContext, Uri.parse(clip))
                clip.startsWith("file://") -> {
                    val path = Uri.parse(clip).path
                        ?: throw IllegalArgumentException("file URI 没有路径：$clip")
                    setDataSource(path)
                }
                else -> setDataSource(clip)
            }
        }

        /** The clip as a [Uri] for the retriever / provider calls. */
        private fun clipUri(clip: String): Uri =
            if (clip.contains("://")) Uri.parse(clip) else Uri.fromFile(File(clip))

        /**
         * Whether the saved clip can still be opened.
         *
         * A live wallpaper outlives the app that set it: a cleanup can delete the
         * copied clip, and a provider can revoke the grant behind a `content://`
         * one. The preference then points at nothing, and handing that to a
         * [MediaPlayer] leaves a released player and a black surface. Checking
         * first keeps the still on screen instead.
         */
        private fun clipIsReadable(clip: String): Boolean {
            return try {
                when {
                    clip.startsWith("content://") || clip.startsWith("android.resource://") -> {
                        val descriptor = appContext.contentResolver
                            .openAssetFileDescriptor(Uri.parse(clip), "r")
                        descriptor?.use { true } ?: false
                    }
                    clip.startsWith("file://") -> {
                        val path = Uri.parse(clip).path
                        !path.isNullOrEmpty() && File(path).isFile
                    }
                    else -> File(clip).isFile
                }
            } catch (error: Throwable) {
                Log.w(TAG, "the saved clip cannot be opened: $clip", error)
                false
            }
        }

        /** `widthxheight` of the surface the decoder draws into, for the logs. */
        private fun surfaceSize(): String = try {
            val frame = surfaceHolder?.surfaceFrame
            if (frame != null) "${frame.width()}x${frame.height()}" else "unknown"
        } catch (error: Throwable) {
            "unknown"
        }

        // ----------------------------------------------------------------- still

        /**
         * Paints the fallback frame: the still the app stored, else the poster
         * extracted from the clip, else the placeholder gradient. Centre-crop is
         * the same geometry the still wallpaper and the preview use, so the
         * hand-off between them is seamless.
         *
         * Never throws: a surface the decoder already owns cannot be locked, and
         * failing to paint must not take the wallpaper down (the previous buffer
         * simply stays).
         */
        private fun drawStill() {
            val holder = surfaceHolder ?: return
            if (destroyed) return
            // The decoder is the surface's producer once attached.
            if (player != null) return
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
            val canvas = try {
                holder.lockCanvas()
            } catch (error: Throwable) {
                Log.w(TAG, "could not lock the wallpaper canvas", error)
                null
            }
            if (canvas == null) {
                Log.w(TAG, "wallpaper canvas unavailable; keeping the last frame")
                return
            }

            try {
                val width = canvas.width
                val height = canvas.height
                if (width <= 0 || height <= 0) return
                canvas.drawColor(FALLBACK_BACKGROUND)
                val frame = fallbackFrame()
                if (frame != null) {
                    drawCentreCrop(canvas, frame, width, height)
                } else {
                    Log.w(LIVE_TAG, "no still frame is available; painting the placeholder gradient")
                    drawPlaceholder(canvas, width, height)
                }
            } catch (error: Throwable) {
                Log.w(TAG, "could not paint the still frame", error)
            } finally {
                try {
                    holder.unlockCanvasAndPost(canvas)
                } catch (error: Throwable) {
                    Log.w(TAG, "could not post the still frame", error)
                }
            }
        }

        /**
         * Which file the fallback frame comes from.
         *
         * The **still** the app stored for this wallpaper wins: it is the user's
         * photo, the frame they expect to keep seeing when the clip is missing.
         * The **poster** — the clip's first decoded frame — is the fallback for a
         * caller that never had a still (a bare video with no photo).
         */
        private fun fallbackPath(): String {
            val still = preferences.getString(KEY_STILL, "").orEmpty()
            if (still.isNotEmpty()) return still
            return preferences.getString(KEY_POSTER, "").orEmpty()
        }

        /**
         * The decoded fallback frame, reloaded when the preference points at a
         * different file. A missing / unreadable / undecodable file is reported
         * once per change and resolves null, which selects the placeholder
         * gradient.
         */
        private fun fallbackFrame(): Bitmap? {
            val path = try {
                fallbackPath()
            } catch (error: Throwable) {
                Log.w(TAG, "could not read the fallback frame preference", error)
                return null
            }
            if (fallback != null && fallbackSource == path) return fallback
            fallback?.let { frame ->
                try {
                    if (!frame.isRecycled) frame.recycle()
                } catch (error: Throwable) {
                    Log.w(TAG, "could not recycle the previous fallback frame", error)
                }
            }
            fallback = null
            fallbackSource = path
            if (path.isEmpty()) return null

            val decoded = try {
                decodePoster(path)
            } catch (error: Throwable) {
                // A corrupt / gigantic still must fall through to the placeholder
                // gradient instead of aborting the frame (or the wallpaper).
                Log.w(TAG, "could not decode the fallback frame: $path", error)
                null
            }
            if (decoded == null) {
                Log.w(TAG, "fallback frame missing or undecodable: $path")
                Log.w(LIVE_TAG, "the fallback still frame could not be decoded: $path")
            } else {
                fallback = decoded
            }
            return decoded
        }

        /** Decodes [path] downsampled, so a full-screen still cannot blow the heap. */
        private fun decodePoster(path: String): Bitmap? {
            val file = File(path)
            if (!file.isFile) return null

            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(path, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

            val options = BitmapFactory.Options().apply {
                inSampleSize = sampleSize(bounds.outWidth, bounds.outHeight, MAX_POSTER_DIMENSION)
                inPreferredConfig = Bitmap.Config.ARGB_8888
            }
            return BitmapFactory.decodeFile(path, options)
        }

        /** Largest power-of-two downsample that keeps both sides within [limit]. */
        private fun sampleSize(width: Int, height: Int, limit: Int): Int {
            if (limit <= 0) return 1
            var sample = 1
            while (max(width, height) / (sample * 2) > limit) {
                sample *= 2
            }
            return sample
        }

        /**
         * `object-fit: cover` for the painted frame — the same [CoverGeometry]
         * the preview uses for the clip, so the hand-off from the still wallpaper
         * to the moving one shows the same part of the picture and no frame is
         * ever stretched.
         */
        private fun drawCentreCrop(canvas: Canvas, bitmap: Bitmap, width: Int, height: Int) {
            if (bitmap.isRecycled || bitmap.width <= 0 || bitmap.height <= 0) return
            val destination = CoverGeometry.coverRect(bitmap.width, bitmap.height, width, height)
            canvas.drawBitmap(bitmap, null, destination, posterPaint)
        }

        /**
         * The last-resort frame: a vertical gradient in the app's palette, shown
         * only when the clip's poster could not be extracted. It reads as a
         * deliberate background rather than a failure while playback starts.
         */
        private fun drawPlaceholder(canvas: Canvas, width: Int, height: Int) {
            val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                shader = LinearGradient(
                    0f,
                    0f,
                    0f,
                    height.toFloat(),
                    PLACEHOLDER_TOP,
                    PLACEHOLDER_BOTTOM,
                    Shader.TileMode.CLAMP
                )
            }
            canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), paint)
        }

        // ----------------------------------------------------------- preferences

        /**
         * A new clip while the wallpaper is already live (the app writes the
         * preference from [WallpaperModule.setLiveWallpaperVideo]). The still is
         * repainted first so switching clips never flashes the previous video.
         *
         * The listener can be invoked on the writer's thread (`commit()` notifies
         * in-process listeners synchronously), so the surface work is handed to
         * the engine's main thread before anything is touched.
         */
        override fun onSharedPreferenceChanged(sharedPreferences: SharedPreferences?, key: String?) {
            try {
                if (destroyed) return
                val changed = key ?: return
                mainThread.post {
                    guarded("onSharedPreferenceChanged") {
                        applyPreferenceChange(changed)
                    }
                }
            } catch (error: Throwable) {
                // A preference listener must never take the wallpaper down.
                Log.w(TAG, "could not handle the preference change", error)
                WallflowCrashLog.record(
                    appContext,
                    error,
                    "WallflowLiveWallpaperService.onSharedPreferenceChanged"
                )
            }
        }

        private fun applyPreferenceChange(key: String) {
            if (destroyed) return
            when (key) {
                KEY_CLIP -> {
                    val clip = clipPath()
                    if (clip == appliedClip) return
                    appliedClip = clip
                    // A decode error for the previous clip may have left the
                    // poster stale; reload it before painting.
                    if (clip.isEmpty()) {
                        stopPlayback("clip cleared")
                        drawStill()
                        return
                    }
                    stopPlayback("clip changed")
                    if (visible && surfaceHolder != null) {
                        drawStill()
                        maybeStartPlayback()
                    }
                }
                KEY_POSTER, KEY_STILL -> {
                    // The fallback frame changed without a clip change: re-decode
                    // it on the next paint (the still and the poster are the two
                    // candidates of [fallbackPath], so either invalidation works).
                    fallback?.let { frame ->
                        try {
                            if (!frame.isRecycled) frame.recycle()
                        } catch (error: Throwable) {
                            Log.w(TAG, "could not recycle the fallback frame", error)
                        }
                    }
                    fallback = null
                    fallbackSource = ""
                    if (player == null) drawStill()
                }
            }
        }

        /** The saved clip path / URI, trimmed. */
        private fun clipPath(): String =
            preferences.getString(KEY_CLIP, "").orEmpty().trim()
    }

    companion object {
        /** Log tag for every live-wallpaper event. */
        private const val TAG = "WallflowLiveWallpaper"

        /**
         * The tag the lifecycle transcript is logged under, so a user can filter
         * logcat for `WallflowLive` and see: service onCreate → engine created →
         * onSurfaceCreated → onVisibilityChanged → player prepared → first frame
         * rendered. This is the proof that the selected wallpaper is really this
         * service and that its clip is playing, not just stored.
         */
        private const val LIVE_TAG = "WallflowLive"

        /**
         * Where [WallpaperModule] stores the clip, its poster and its still. The
         * service process is the app's own process (no `android:process`
         * attribute), so a change written by the module is observed live through
         * the preference listener above.
         */
        const val PREFS_NAME = "wallflow_live_wallpaper"

        /** `String`: the clip — an absolute path, `file://` or `content://` URI. */
        const val KEY_CLIP = "clip"

        /** `String`: absolute path of the still frame painted before the video. */
        const val KEY_POSTER = "poster"

        /**
         * `String`: absolute path of the still image the wallpaper falls back to.
         *
         * The poster is the clip's first frame, so it says nothing about what the
         * wallpaper should look like when the clip itself is gone. The still is
         * the photo the wallpaper is *about*; [VideoEngine.fallbackPath] prefers it
         * and falls back to [KEY_POSTER] when the caller never had one.
         */
        const val KEY_STILL = "still"

        /**
         * `Long`: when the system last bound this service's engine. Written by the
         * engine, read by [WallpaperModule]'s selection check: the OS only reports
         * the current wallpaper to apps that hold `QUERY_WALLPAPER` (API 34+), so a
         * bind is the evidence that has to stand in for it.
         */
        const val KEY_ENGINE_BOUND_AT = "engine_bound_at"

        /**
         * `Long`: when the app last opened the system live-wallpaper picker. A bind
         * after this stamp is a confirmed selection; an older one means the user is
         * still on another wallpaper (or cancelled).
         */
        const val KEY_PICK_REQUESTED_AT = "pick_requested_at"

        /** Opaque black behind the poster, so a transparent PNG never shows through. */
        private const val FALLBACK_BACKGROUND = 0xFF000000.toInt()

        /** Placeholder gradient: the app's night-blue palette. */
        private const val PLACEHOLDER_TOP = 0xFF0E1726.toInt()
        private const val PLACEHOLDER_BOTTOM = 0xFF1B2A44.toInt()

        /** Posters are only the first frame; there is no reason to hold 4K in memory. */
        private const val MAX_POSTER_DIMENSION = 1080

        /**
         * This app's live-wallpaper preferences. Shared by the module (writer)
         * and the engine (reader).
         */
        fun prefs(context: Context): SharedPreferences =
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

        /** The saved clip, or "" when no clip was ever stored. */
        fun clip(context: Context): String =
            prefs(context).getString(KEY_CLIP, "").orEmpty()

        /** The saved poster path, or "" when the clip had no extractable frame. */
        fun poster(context: Context): String =
            prefs(context).getString(KEY_POSTER, "").orEmpty()

        /** The saved still path, or "" when the caller never supplied a photo. */
        fun still(context: Context): String =
            prefs(context).getString(KEY_STILL, "").orEmpty()

        /**
         * Forget the clip, its poster and its still. Called when the clip is
         * removed from the app; the engine notices through its preference listener
         * and keeps showing the last frame it painted.
         */
        fun clear(context: Context) {
            prefs(context).edit()
                .remove(KEY_CLIP)
                .remove(KEY_POSTER)
                .remove(KEY_STILL)
                .apply()
        }
    }
}
