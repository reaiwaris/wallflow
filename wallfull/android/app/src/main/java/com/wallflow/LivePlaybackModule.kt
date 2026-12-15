package com.wallflow

import android.content.Context
import android.graphics.RectF
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaPlayer
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import android.util.Log
import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.VideoView
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.annotations.ReactProp
import java.io.BufferedInputStream
import java.io.Closeable
import java.io.File
import java.io.FileDescriptor
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Live Photo style support — the practical Android equivalent of an iOS Live
 * Photo: **a still image plus an optional short video**.
 *
 * Android has no public "Live Photo" API and no public API that writes an
 * animated wallpaper (a live wallpaper is a `WallpaperService` the user picks
 * in the system picker, not something an app can set on its behalf), so the
 * feature is scoped as follows:
 *
 *  - [hasMotionPhoto] tells JS whether a picked image carries a motion video —
 *    a Motion Photo (the MP4 appended to the JPEG that Pixel / Samsung / GCam
 *    write) or a plain video the user picked.
 *  - [extractMotionVideo] copies that video out of the container into the app
 *    cache and answers its path, which is what [LiveVideoView] replays.
 *  - Setting the wallpaper itself keeps writing the **still frame** through
 *    [WallpaperModule]; the replay only ever happens inside the app. The apply
 *    bubble states that limitation (系统限制，动态效果仅在应用内播放).
 *
 * Detection deliberately does not depend on a JPEG metadata library:
 * `androidx.exifinterface` is not on this app's classpath, so the XMP packet is
 * read straight from the file bytes. `ExifInterface` would only add a tiny
 * amount here — the byte offset of the video lives in the XMP packet itself —
 * and every candidate range is verified with [MediaExtractor] anyway, which is
 * the check that actually proves there is a playable video track.
 */
class LivePlaybackModule(private val context: ReactApplicationContext) :
    ReactContextBaseJavaModule(context) {

    override fun getName() = "LivePlaybackModule"

    /**
     * Whether [uri] carries a playable short video next to its still frame.
     *
     * `true` for a Motion Photo (the video is extracted from the JPEG trailer)
     * and for a picked video clip, `false` for every ordinary photo — including
     * a JPEG whose XMP claims a motion track but whose bytes do not contain one
     * the platform can decode, because the badge must never offer a replay that
     * cannot happen.
     *
     * Never rejects: an unreadable uri resolves `false`, which is the same
     * answer as "no motion photo here" for the caller.
     */
    @ReactMethod
    fun hasMotionPhoto(uri: String, promise: Promise) {
        val source = uri.trim()
        if (source.isEmpty()) {
            promise.resolve(false)
            return
        }

        try {
            val opened = openSource(source) ?: run {
                promise.resolve(false)
                return
            }
            try {
                promise.resolve(detectIn(opened) != null)
            } finally {
                opened.close()
            }
        } catch (error: Exception) {
            Log.w(TAG, "hasMotionPhoto could not inspect ${source.take(160)}", error)
            promise.resolve(false)
        } catch (error: OutOfMemoryError) {
            Log.w(TAG, "hasMotionPhoto ran out of memory on ${source.take(160)}", error)
            promise.resolve(false)
        }
    }

    /**
     * Writes the embedded motion video of [uri] to the app cache and resolves
     * with its **absolute path** (`/data/user/0/<pkg>/cache/live/live-<digest>.mp4`).
     *
     * The file is reused when a previous extraction already produced exactly the
     * same number of bytes, so replaying a clip twice copies it once. Rejects
     * with `E_LIVE_NO_VIDEO` when there is nothing to extract and
     * `E_LIVE_EXTRACT` when the bytes could not be written.
     */
    @ReactMethod
    fun extractMotionVideo(uri: String, promise: Promise) {
        val source = uri.trim()
        if (source.isEmpty()) {
            promise.reject("E_LIVE_URI", "动态照片地址为空，无法提取视频")
            return
        }

        try {
            val opened = openSource(source) ?: throw IOException("无法打开动态照片")
            try {
                val video = detectIn(opened)
                if (video == null) {
                    promise.reject("E_LIVE_NO_VIDEO", "这张图片里没有可播放的视频")
                    return
                }
                promise.resolve(writeToCache(opened, source, video).absolutePath)
            } finally {
                opened.close()
            }
        } catch (error: IOException) {
            Log.e(TAG, "extractMotionVideo could not write the clip", error)
            promise.reject("E_LIVE_EXTRACT", "无法提取动态照片的视频：${describe(error)}", error)
        } catch (error: Exception) {
            Log.e(TAG, "extractMotionVideo failed", error)
            promise.reject("E_LIVE_EXTRACT", "无法提取动态照片的视频：${describe(error)}", error)
        } catch (error: OutOfMemoryError) {
            Log.e(TAG, "extractMotionVideo ran out of memory", error)
            promise.reject("E_LIVE_MEMORY", "动态照片过大，无法提取视频")
        }
    }

    /* ------------------------------------------------------------- detection */

    /** One byte range of the container that holds the motion video. */
    private data class EmbeddedVideo(val start: Long, val length: Long)

    /**
     * Finds the motion video inside an already opened source, or null.
     *
     * Three shapes are handled, in this order:
     *
     *  1. a still (JPEG) whose XMP packet names the appended video by length
     *     (`GCamera:MicroVideoOffset`, Google Motion Photo) or by item length
     *     (`Item:Length` next to `Item:Mime="video/mp4"`, Samsung / HEIF-ish
     *     XMP). The video is the tail of the file, so `start = total - length`.
     *  2. a still with a motion marker but no usable number: the appended MP4's
     *     own `ftyp` box is located from the tail of the file.
     *  3. a picked video clip: the container *is* the video, so the range is the
     *     whole file.
     *
     * Every candidate is confirmed with [hasVideoTrack] before it is returned,
     * so a wrong offset degrades to "no motion photo" instead of a broken replay.
     */
    private fun detectIn(opened: OpenedSource): EmbeddedVideo? {
        val total = opened.totalLength
        if (total <= 0L) return null

        val head = opened.read(0L, min(total, HEAD_LIMIT))
        val jpegStill = head.size >= 2 && head[0] == 0xFF.toByte() && head[1] == 0xD8.toByte()
        val headText = String(head, Charsets.ISO_8859_1)
        val claimsMotion = MOTION_MARKERS.any { marker -> headText.contains(marker) }

        if (jpegStill || claimsMotion) {
            for (candidate in motionCandidates(headText, total)) {
                if (hasVideoTrack(opened, candidate.start, candidate.length)) return candidate
            }

            val trailer = trailerStart(opened, total)
            if (trailer != null) {
                val length = total - trailer
                if (length >= MIN_VIDEO_BYTES && hasVideoTrack(opened, trailer, length)) {
                    return EmbeddedVideo(trailer, length)
                }
            }
        }

        // A picked clip: the moving half of the pair, with no still of its own.
        if (!jpegStill && hasVideoTrack(opened, 0L, total)) return EmbeddedVideo(0L, total)
        return null
    }

    /**
     * Every trailing byte range the XMP packet points at, newest format first.
     *
     * Both numbers are candidates rather than facts: a Samsung `Item:Length`
     * list also carries the *still's* length, and the first matching item is not
     * necessarily the video. [hasVideoTrack] picks the entry that really holds a
     * video track.
     */
    private fun motionCandidates(headText: String, total: Long): List<EmbeddedVideo> {
        val candidates = LinkedHashSet<EmbeddedVideo>()

        MICRO_VIDEO_OFFSET.findAll(headText).forEach { match ->
            val length = match.groupValues.getOrNull(1)?.toLongOrNull() ?: return@forEach
            if (length in MIN_VIDEO_BYTES..total) {
                candidates.add(EmbeddedVideo(total - length, length))
            }
        }

        ITEM_LENGTH.findAll(headText).forEach { match ->
            val length = match.groupValues.getOrNull(1)?.toLongOrNull() ?: return@forEach
            if (length in MIN_VIDEO_BYTES..total) {
                candidates.add(EmbeddedVideo(total - length, length))
            }
        }

        return candidates.toList()
    }

    /**
     * Where the appended MP4 starts, found from its own `ftyp` box: the box is
     * a 4-byte big-endian size followed by the ASCII `ftyp`. The last match in
     * the tail wins, because the still's XMP / EXIF data sits before it.
     */
    private fun trailerStart(opened: OpenedSource, total: Long): Long? {
        val size = min(total, TAIL_LIMIT)
        if (size <= 0L) return null

        val tail = opened.read(total - size, size)
        if (tail.size < MIN_BOX_BYTES) return null

        val text = String(tail, Charsets.ISO_8859_1)
        // Where `tail[0]` really sits in the file: a short read at EOF would
        // otherwise shift every computed offset.
        val base = total - tail.size
        var index = text.lastIndexOf(FTYP_BOX)
        while (index >= 4) {
            val boxStart = index - 4
            val boxSize = readUInt32(tail, boxStart)
            // A plausible box is at least its own header, and never larger than
            // what follows it in the tail.
            if (boxSize in MIN_BOX_BYTES..(tail.size - boxStart)) {
                return base + boxStart
            }
            index = text.lastIndexOf(FTYP_BOX, index - 1)
        }
        return null
    }

    /** Whether [start] / [length] in [opened] carries a decodable video track. */
    private fun hasVideoTrack(opened: OpenedSource, start: Long, length: Long): Boolean {
        if (start < 0L || length <= 0L) return false

        return try {
            val extractor = MediaExtractor()
            try {
                extractor.setDataSource(
                    opened.mediaDescriptor,
                    opened.startOffset + start,
                    length
                )
                for (index in 0 until extractor.trackCount) {
                    val mime = extractor.getTrackFormat(index)
                        .getString(MediaFormat.KEY_MIME)
                        .orEmpty()
                    if (mime.startsWith("video/")) return true
                }
                false
            } finally {
                extractor.release()
            }
        } catch (error: Exception) {
            // A still JPEG is not an MP4; the extractor refusing it IS the answer.
            Log.d(TAG, "no video track at $start ($length bytes): ${describe(error)}")
            false
        }
    }

    /* --------------------------------------------------------------- writing */

    /** Copies the [video] range into the cache and resolves the cache file. */
    private fun writeToCache(opened: OpenedSource, source: String, video: EmbeddedVideo): File {
        val target = cacheFileFor(source)
        if (target.isFile && video.length > 0L && target.length() == video.length) {
            return target
        }

        val temporary = File(target.parentFile, "${target.name}.part")
        if (temporary.isFile) temporary.delete()

        try {
            opened.streamAt(video.start).use { input ->
                FileOutputStream(temporary).use { output ->
                    val buffer = ByteArray(BUFFER_SIZE)
                    var remaining = video.length
                    while (remaining > 0L) {
                        val read = input.read(buffer, 0, min(buffer.size.toLong(), remaining).toInt())
                        if (read <= 0) break
                        output.write(buffer, 0, read)
                        remaining -= read.toLong()
                    }
                    output.flush()
                }
            }

            // A clipped copy would play for a fraction of a second and look like
            // a bug, so an incomplete extraction is an error, not a short clip.
            if (temporary.length() != video.length) {
                throw IOException("视频只写入了 ${temporary.length()} / ${video.length} 字节")
            }
            if (target.isFile) target.delete()
            if (!temporary.renameTo(target)) throw IOException("无法写入视频缓存")
            return target
        } catch (error: Exception) {
            temporary.delete()
            throw error
        }
    }

    /** `<cache>/live/live-<digest>.mp4` — one stable name per source uri. */
    private fun cacheFileFor(source: String): File =
        File(liveCacheDir(), "live-${digest(source)}.mp4")

    private fun liveCacheDir(): File =
        File(context.cacheDir, "live").apply { if (!isDirectory) mkdirs() }

    /** Short, stable, collision-resistant file name fragment for [source]. */
    private fun digest(source: String): String {
        return try {
            val bytes = MessageDigest.getInstance("SHA-1")
                .digest(source.toByteArray(Charsets.UTF_8))
            bytes.take(DIGEST_BYTES).joinToString("") { byte -> "%02x".format(byte) }
        } catch (error: Exception) {
            Integer.toHexString(source.hashCode())
        }
    }

    /* ----------------------------------------------------------------- source */

    /**
     * A seekable view over the picked uri.
     *
     * `content://` uris are **not** copied: the descriptor a provider hands out
     * can be sliced with `MediaExtractor.setDataSource(fd, offset, length)` and
     * seeked with a channel, which is what makes a Motion Photo extractable
     * without writing the whole photo to disk first. A provider that cannot
     * report a length falls back to a cache copy, because absolute offsets are
     * impossible over a stream of unknown size.
     */
    private inner class OpenedSource(
        private val uri: Uri?,
        private val file: File?,
        private val descriptor: FileDescriptor?,
        val startOffset: Long,
        declaredLength: Long,
        private val closeables: MutableList<Closeable>,
        private val ephemeral: Boolean = false
    ) : Closeable {

        private var mediaStream: FileInputStream? = null

        val totalLength: Long =
            if (declaredLength > 0L) declaredLength else (file?.length() ?: 0L)

        /**
         * The descriptor [MediaExtractor] slices. For a content uri it is the
         * provider's own descriptor (the extractor dups it internally), for a
         * file it is one stream kept open for exactly that purpose.
         */
        val mediaDescriptor: FileDescriptor
            get() {
                descriptor?.let { return it }
                mediaStream?.let { return it.fd }
                val stream = FileInputStream(requireNotNull(file))
                mediaStream = stream
                closeables.add(stream)
                return stream.fd
            }

        /**
         * A stream over the asset starting at [offset] (relative to its start).
         *
         * Reads re-open the provider instead of sharing the descriptor the
         * extractor holds: closing a `FileInputStream` closes its descriptor, so
         * a shared one would break the extractor's slice between two reads.
         */
        fun streamAt(offset: Long): InputStream {
            val absolute = startOffset + offset.coerceAtLeast(0L)
            val stream: FileInputStream = if (file != null) {
                FileInputStream(file)
            } else {
                // The asset form (not `openFileDescriptor`) is the one that also
                // answers for a range: `startOffset` is skipped below, so a
                // provider that stores the asset behind a prefix still reads
                // from the right byte.
                val asset = context.contentResolver
                    .openAssetFileDescriptor(requireNotNull(uri), "r")
                    ?: throw IOException("无法重新打开动态照片")
                val parcel = asset.parcelFileDescriptor
                    ?: throw IOException("动态照片没有可读的文件描述符")
                // The stream owns the descriptor from here on. The wrapper is
                // deliberately not closed as well: that would close the same
                // descriptor a second time.
                ParcelFileDescriptor.AutoCloseInputStream(parcel)
            }

            try {
                // `AutoCloseInputStream` is a FileInputStream, so both branches
                // can seek with the channel of their own descriptor.
                stream.channel.position(absolute)
            } catch (error: Exception) {
                // A pipe cannot seek: consume the prefix instead.
                skipFully(stream, absolute)
            }
            return BufferedInputStream(stream, BUFFER_SIZE)
        }

        /** [size] bytes at [offset], both relative to the asset start. */
        fun read(offset: Long, size: Long): ByteArray {
            if (size <= 0L || size > Int.MAX_VALUE) return ByteArray(0)
            return streamAt(offset).use { stream -> readFully(stream, size.toInt()) }
        }

        override fun close() {
            closeables.reversed().forEach { closeable -> runCatching { closeable.close() } }
            closeables.clear()
            mediaStream = null
            if (ephemeral) file?.delete()
        }
    }

    /** Opens [source] for random access, or null when it cannot be read at all. */
    private fun openSource(source: String): OpenedSource? {
        // 1) a real file path (file://, an absolute path)
        localPath(source)?.let { path ->
            val file = File(path)
            if (file.isFile) {
                return OpenedSource(null, file, null, 0L, file.length(), mutableListOf())
            }
        }

        // 2) a content provider descriptor: seekable, sliced by the extractor
        if (source.startsWith("content://") ||
            source.startsWith("android.resource://") ||
            source.startsWith("file://")
        ) {
            val uri = Uri.parse(source)
            try {
                val descriptor = context.contentResolver.openAssetFileDescriptor(uri, "r")
                val parcel = descriptor?.parcelFileDescriptor
                if (descriptor != null && parcel != null) {
                    val declared: Long = descriptor.declaredLength
                    val stat: Long = parcel.statSize
                    val size: Long = when {
                        declared > 0L -> declared
                        stat > 0L -> stat
                        else -> openableSize(uri)
                    }
                    if (size > 0L) {
                        return OpenedSource(
                            uri,
                            null,
                            parcel.fileDescriptor,
                            descriptor.startOffset,
                            size,
                            mutableListOf(descriptor)
                        )
                    }
                }
                runCatching { descriptor?.close() }
            } catch (error: Exception) {
                Log.d(TAG, "no asset descriptor for ${source.take(120)}", error)
            }
        }

        // 3) last resort: a cache copy that can be seeked
        val copy = copySourceToCache(source) ?: return null
        return OpenedSource(null, copy, null, 0L, copy.length(), mutableListOf(), ephemeral = true)
    }

    /** The filesystem path behind [source], or null when there is none. */
    private fun localPath(source: String): String? = when {
        source.startsWith("file://") -> Uri.parse(source).path?.takeIf { it.isNotEmpty() }
        source.startsWith("/") -> source
        else -> null
    }

    /** Provider-reported byte size of [uri], or -1 when it does not answer. */
    private fun openableSize(uri: Uri): Long {
        return try {
            context.contentResolver
                .query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)
                ?.use { cursor ->
                    if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getLong(0) else -1L
                } ?: -1L
        } catch (error: Exception) {
            -1L
        }
    }

    /**
     * Copies [source] into the cache so the bytes can be seeked.
     *
     * A `.bin` copy (not `.jpg`) is intentional: nothing else in the app may
     * mistake this internal probe buffer for the user's photo.
     */
    private fun copySourceToCache(source: String): File? {
        return try {
            val input = context.contentResolver.openInputStream(Uri.parse(source)) ?: return null
            val file = File(liveCacheDir(), "source-${digest(source)}.bin")
            input.use { stream ->
                FileOutputStream(file).use { output -> stream.copyTo(output, BUFFER_SIZE) }
            }
            file
        } catch (error: Exception) {
            Log.d(TAG, "could not copy ${source.take(120)}", error)
            null
        }
    }

    /* ------------------------------------------------------------------ utils */

    private fun readFully(stream: InputStream, size: Int): ByteArray {
        val buffer = ByteArray(size)
        var offset = 0
        while (offset < size) {
            val read = stream.read(buffer, offset, size - offset)
            if (read <= 0) break
            offset += read
        }
        return if (offset == size) buffer else buffer.copyOf(offset)
    }

    private fun skipFully(stream: InputStream, count: Long) {
        var remaining = count
        while (remaining > 0L) {
            val skipped = stream.skip(remaining)
            if (skipped > 0L) {
                remaining -= skipped
                continue
            }
            if (stream.read() < 0) return
            remaining -= 1L
        }
    }

    private fun readUInt32(bytes: ByteArray, offset: Int): Long {
        if (offset < 0 || offset + 4 > bytes.size) return -1L
        return ((bytes[offset].toLong() and 0xFF) shl 24) or
            ((bytes[offset + 1].toLong() and 0xFF) shl 16) or
            ((bytes[offset + 2].toLong() and 0xFF) shl 8) or
            (bytes[offset + 3].toLong() and 0xFF)
    }

    private fun describe(error: Exception): String {
        val detail = error.message?.trim().orEmpty()
        return if (detail.isEmpty()) error.javaClass.simpleName else detail
    }

    companion object {
        private const val TAG = "WallflowLive"

        /** The XMP attribute Google Motion Photos use: the video's byte length. */
        private val MICRO_VIDEO_OFFSET =
            Regex("""GCamera:MicroVideoOffset\s*=\s*["']?(\d{1,12})""")

        /** The XMP attribute of the directory form (Samsung / ISO 21496 style). */
        private val ITEM_LENGTH = Regex("""Item:Length\s*=\s*["']?(\d{1,12})""")

        /** Anything that proves the still claims to carry a motion video. */
        private val MOTION_MARKERS = listOf(
            "MicroVideo",
            "MotionPhoto",
            "Item:Mime=\"video/",
            "Item:Mime='video/"
        )

        private const val FTYP_BOX = "ftyp"

        /** How much of the file the XMP packet is searched in. */
        private const val HEAD_LIMIT = 256L * 1024L

        /** How much of the tail the appended MP4's `ftyp` box is searched in. */
        private const val TAIL_LIMIT = 4L * 1024L * 1024L

        /** Anything shorter than this is a thumbnail, not a motion clip. */
        private const val MIN_VIDEO_BYTES = 1024L

        /** An MP4 box header is 8 bytes; a box shorter than this is not one. */
        private const val MIN_BOX_BYTES = 16L

        private const val BUFFER_SIZE = 64 * 1024

        /** Bytes of the SHA-1 digest used in a cache file name (16 hex chars). */
        private const val DIGEST_BYTES = 8
    }
}

/**
 * `object-fit: cover` geometry — the maths `Image resizeMode="cover"` uses —
 * shared by the in-app replay ([LiveVideoView]) and the live wallpaper service
 * ([WallflowLiveWallpaperService]).
 *
 * A clip is **never** stretched: it is scaled uniformly until it covers the
 * target, and the overlong axis is cropped. Keeping the one implementation here
 * is what makes the preview and the wallpaper show the same part of the clip.
 */
internal object CoverGeometry {

    /**
     * width / height of [uri], with its rotation metadata applied, or `0` when
     * the clip cannot be inspected.
     *
     * The rotation matters: a phone records portrait video as a landscape frame
     * plus a 90° flag, and using the stored width / height would crop the wrong
     * axis (and letterbox the clip into a stretched-looking box).
     */
    fun aspectOf(context: Context, uri: Uri): Float {
        val retriever = MediaMetadataRetriever()
        return try {
            retriever.setDataSource(context, uri)
            aspectOf(
                retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)
                    ?.toIntOrNull() ?: 0,
                retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)
                    ?.toIntOrNull() ?: 0,
                retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)
                    ?.toIntOrNull() ?: 0
            )
        } catch (error: Throwable) {
            Log.w(TAG, "could not read the clip aspect: ${error.message}")
            0f
        } finally {
            try {
                retriever.release()
            } catch (_: Throwable) {
                // A retriever that cannot be released is not worth a failure.
            }
        }
    }

    /** [width] × [height] as a ratio, a quarter turn of [rotation] applied. */
    fun aspectOf(width: Int, height: Int, rotation: Int = 0): Float {
        if (width <= 0 || height <= 0) return 0f
        return if (rotation % 180 == 0) {
            width.toFloat() / height
        } else {
            height.toFloat() / width
        }
    }

    /**
     * The layout size of a `cover` clip with [aspect] inside a [width] × [height]
     * box: one axis matches exactly, the other overflows so the parent clips it.
     * Returns null when there is nothing to cover (unknown aspect / empty box).
     */
    fun coverSize(aspect: Float, width: Int, height: Int): CoverSize? {
        if (aspect <= 0f || width <= 0 || height <= 0) return null
        val boxAspect = width.toFloat() / height
        return if (aspect > boxAspect) {
            // Wider than the box: match the height, overflow horizontally.
            CoverSize(height = height, width = (height * aspect).roundToInt())
        } else {
            // Taller / equal: match the width, overflow vertically.
            CoverSize(width = width, height = (width / aspect).roundToInt())
        }
    }

    /**
     * Where a [sourceWidth] × [sourceHeight] frame lands inside
     * [width] × [height]: uniform scale, centred, cropped on the overlong axis.
     */
    fun coverRect(sourceWidth: Int, sourceHeight: Int, width: Int, height: Int): RectF {
        val scale = coverScale(sourceWidth, sourceHeight, width, height)
        if (scale <= 0f) return RectF(0f, 0f, width.toFloat(), height.toFloat())
        val drawnWidth = sourceWidth * scale
        val drawnHeight = sourceHeight * scale
        val left = (width - drawnWidth) / 2f
        val top = (height - drawnHeight) / 2f
        return RectF(left, top, left + drawnWidth, top + drawnHeight)
    }

    /** The uniform scale that makes the source cover the target on both axes. */
    fun coverScale(sourceWidth: Int, sourceHeight: Int, width: Int, height: Int): Float {
        if (sourceWidth <= 0 || sourceHeight <= 0 || width <= 0 || height <= 0) return 0f
        return max(
            width.toFloat() / sourceWidth,
            height.toFloat() / sourceHeight
        )
    }

    private const val TAG = "WallflowLive"
}

/** The uniform, cropped layout size of a `cover` clip. */
internal data class CoverSize(val width: Int, val height: Int)

/**
 * The replay surface the preview mounts through
 * `requireNativeComponent('LiveVideoView')` (`src/services/live.ts`):
 * a `VideoView` filling the view, looping the extracted clip, muted by default.
 *
 * The clip is **centre-cropped** ([CoverGeometry]): its layout box is the
 * `cover` size of the viewport, so the FrameLayout clips the overlong axis and
 * the pixels are never stretched. A `VideoView` left at MATCH_PARENT would
 * letterbox (or, with a player scaling mode that fits, distort) every clip whose
 * aspect differs from the screen.
 *
 * The app never draws a video player UI here — the preview covers the whole
 * screen with this view while the clip runs and a tap anywhere stops it (the JS
 * overlay owns that gesture). The player is stopped the moment React drops the
 * view, so a preview that is popped mid-replay cannot keep decoding audio in the
 * background.
 */
class LiveVideoView(context: Context) : FrameLayout(context) {

    private val videoView = VideoView(context)
    private var source: Uri? = null
    private var player: MediaPlayer? = null
    private var looping = true
    private var muted = true
    private var paused = false
    private var videoAspect = 0f
    /** Whether a detach stopped a clip that an attach has to resume. */
    private var resumeOnAttach = false

    init {
        // No MediaController: the replay is a tap-to-stop overlay, not a player.
        videoView.layoutParams = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        )
        addView(videoView)

        videoView.setOnPreparedListener { prepared ->
            player = prepared
            // MediaMetadataRetriever can refuse a clip the player itself handles
            // (a container it does not parse, a provider that only streams to the
            // decoder). The prepared player reports the frame size, so the crop
            // still happens instead of a letterboxed picture.
            if (videoAspect <= 0f) {
                val aspect = CoverGeometry.aspectOf(prepared.videoWidth, prepared.videoHeight)
                if (aspect > 0f) {
                    videoAspect = aspect
                    centerCrop()
                }
            }
            prepared.isLooping = looping
            if (muted) prepared.setVolume(0f, 0f)
            if (!paused) startPlayback()
        }
        videoView.setOnCompletionListener {
            // isLooping already repeats the clip; this is the belt-and-braces
            // path for an OEM player that ignores it.
            if (looping && source != null) {
                videoView.seekTo(0)
                videoView.start()
            }
        }

        videoView.setOnErrorListener { _, what, extra ->
            Log.w(TAG, "LiveVideoView playback failed (what=$what extra=$extra)")
            true
        }
    }

    /** Sets the clip to replay; null stops and clears the player. */
    fun setSource(value: String?) {
        val next = resolve(value)
        if (next == source) return

        source = next
        player = null
        if (next == null) {
            videoView.stopPlayback()
            return
        }

        // The clip's own aspect first (rotation applied), so the layout is right
        // before the first frame; the prepared player corrects it if the
        // metadata retriever could not read the container.
        videoAspect = CoverGeometry.aspectOf(context, next)
        centerCrop()
        videoView.setVideoURI(next)
        if (!paused) startPlayback()
    }

    fun setLooping(value: Boolean) {
        looping = value
        player?.isLooping = value
    }

    fun setMuted(value: Boolean) {
        muted = value
        player?.setVolume(if (value) 0f else 1f, if (value) 0f else 1f)
    }

    fun setPaused(value: Boolean) {
        paused = value
        if (value) videoView.pause() else startPlayback()
    }

    /** Stops playback and releases the player — called when React drops the view. */
    fun release() {
        player = null
        source = null
        resumeOnAttach = false
        videoView.stopPlayback()
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        // The first attach follows the props logically (React sets `source`
        // before the view joins the window), so only a *re*-attach — a
        // configuration change, a detour through another window — has to
        // restart the clip; restarting on the first one would prepare the same
        // file twice.
        if (!resumeOnAttach) return
        resumeOnAttach = false
        val current = source ?: return
        videoView.setVideoURI(current)
        if (!paused) startPlayback()
    }

    override fun onDetachedFromWindow() {
        resumeOnAttach = source != null
        videoView.stopPlayback()
        player = null
        super.onDetachedFromWindow()
    }

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        super.onLayout(changed, left, top, right, bottom)
        if (changed) centerCrop()
    }

    private fun startPlayback() {
        // VideoView defers start() until the surface is ready, so this is safe
        // before the first frame is decoded.
        videoView.start()
    }

    /**
     * `object-fit: cover` for the clip: the video keeps its aspect ratio, the
     * layout box is the [CoverGeometry.coverSize] of the view and the overlong
     * axis overflows, which the FrameLayout clips. A `VideoView` stretched to the
     * view bounds would distort every clip the user imported at a different
     * aspect ratio than the screen.
     */
    private fun centerCrop() {
        if (videoAspect <= 0f) return
        val sized = CoverGeometry.coverSize(videoAspect, width, height) ?: return

        val params = (videoView.layoutParams as? FrameLayout.LayoutParams)
            ?: FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        if (params.width == sized.width && params.height == sized.height) return
        params.width = sized.width
        params.height = sized.height
        params.gravity = Gravity.CENTER
        videoView.layoutParams = params
    }

    /** A clip path, a `file://` uri and a `content://` uri all resolve here. */
    private fun resolve(value: String?): Uri? {
        val trimmed = value?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        return when {
            trimmed.startsWith("/") -> Uri.fromFile(File(trimmed))
            trimmed.contains("://") -> Uri.parse(trimmed)
            else -> Uri.fromFile(File(trimmed))
        }
    }

    private companion object {
        private const val TAG = "WallflowLive"
    }
}

/**
 * Registers [LiveVideoView] as `LiveVideoView` for `requireNativeComponent`.
 *
 * A legacy `ViewManager` is deliberate: the app's bridge is built from a
 * `ReactPackage` ([WallpaperPackage]), and React Native's Fabric interop layer
 * (`useFabricInterop`, on by default) mounts these view managers unchanged on
 * the new architecture.
 */
class LiveVideoViewManager : SimpleViewManager<LiveVideoView>() {

    override fun getName() = "LiveVideoView"

    override fun createViewInstance(reactContext: ThemedReactContext): LiveVideoView =
        LiveVideoView(reactContext)

    @ReactProp(name = "source")
    fun setSource(view: LiveVideoView, source: String?) = view.setSource(source)

    @ReactProp(name = "looping", defaultBoolean = true)
    fun setLooping(view: LiveVideoView, looping: Boolean) = view.setLooping(looping)

    @ReactProp(name = "muted", defaultBoolean = true)
    fun setMuted(view: LiveVideoView, muted: Boolean) = view.setMuted(muted)

    @ReactProp(name = "paused", defaultBoolean = false)
    fun setPaused(view: LiveVideoView, paused: Boolean) = view.setPaused(paused)

    override fun onDropViewInstance(view: LiveVideoView) {
        view.release()
        super.onDropViewInstance(view)
    }
}
