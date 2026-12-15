package com.wallflow

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import androidx.core.content.FileProvider
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean

/**
 * In-app update delivery: downloads the release APK into app storage and hands
 * it to the system package installer, so 立即更新 never leaves the app for a
 * browser / downloader round-trip.
 *
 * The heavy lifting lives here instead of in [WallpaperModule] so the bridge
 * methods stay one-liners and the download / install rules can be read without
 * scrolling past the wallpaper engine.
 *
 * **Storage.** The APK is written to `cacheDir/updates/` (a partial `.part`
 * file first, renamed only after it validated). That directory is the one
 * `res/xml/file_paths.xml` exposes through the `${applicationId}.fileprovider`
 * provider, and it is a cache: the OS may clear it, which is fine because JS
 * re-downloads whenever it has no remembered path.
 *
 * **Validation.** A file is only accepted as an APK when it is at least
 * [MIN_APK_BYTES] and starts with the ZIP local-file marker `PK`. The check
 * runs after the download *and* again in [installApk], because the path is
 * passed back from JS.
 *
 * **Install permission (API 26+).** `REQUEST_INSTALL_PACKAGES` is declared in
 * the manifest, but the user still has to switch on "Install unknown apps" for
 * this app once. `canRequestPackageInstalls()` is the authoritative check;
 * when it is false [installApk] opens
 * `ACTION_MANAGE_UNKNOWN_APP_SOURCES` for our package and resolves
 * `{ needsPermission: true }` instead of starting the installer. JS tells the
 * user, offers 允许安装, and the next 立即更新 installs without re-downloading.
 * On API 24-25 there is no per-app grant: the installer itself asks the user
 * for the global "Unknown sources" switch, so the permission branch is skipped.
 */
internal object UpdateInstaller {

    /** Device event JS listens to through `subscribeUpdateProgress`. */
    const val EVENT_UPDATE_PROGRESS = "WallflowUpdateProgress"

    /** Folder under `cacheDir` exposed by the FileProvider. */
    private const val UPDATES_FOLDER = "updates"

    /** File name used when JS does not pass a usable one. */
    private const val FALLBACK_FILE_NAME = "wallflow-update.apk"

    /** A real WallFlow APK is far larger; anything smaller is an error page. */
    private const val MIN_APK_BYTES = 1024L * 1024L

    private const val CONNECT_TIMEOUT_MS = 15_000
    private const val READ_TIMEOUT_MS = 60_000

    /** At most four progress events per second. */
    private const val PROGRESS_INTERVAL_MS = 250L

    private const val BUFFER_BYTES = 64 * 1024

    private const val MIME_APK = "application/vnd.android.package-archive"

    private const val TAG = "WallflowUpdate"

    /** One download at a time; a second request answers "正在下载" instead of racing. */
    private val downloading = AtomicBoolean(false)

    /* ------------------------------------------------------------- download */

    /**
     * Downloads [url] into `cacheDir/updates/<fileName>` on a worker thread and
     * resolves the absolute path of the validated APK.
     *
     * Never throws: every failure (bad URL, HTTP error, network loss, disk
     * error, invalid bytes) rejects with a short Chinese message. While the
     * download runs, `WallflowUpdateProgress` is emitted at most every
     * [PROGRESS_INTERVAL_MS] with `{ percent, downloaded, total }`; the last
     * event is always 100 %.
     */
    fun downloadApk(
        context: ReactApplicationContext,
        url: String,
        fileName: String,
        promise: Promise
    ) {
        val trimmed = url.trim()
        if (trimmed.isEmpty()) {
            rejectSafely(promise, "E_UPDATE_URL", "下载地址为空")
            return
        }
        val scheme = trimmed.lowercase()
        if (!scheme.startsWith("http://") && !scheme.startsWith("https://")) {
            rejectSafely(promise, "E_UPDATE_URL", "下载地址无效")
            return
        }
        if (!downloading.compareAndSet(false, true)) {
            rejectSafely(promise, "E_UPDATE_BUSY", "正在下载更新，请稍候")
            return
        }

        val targetName = safeFileName(fileName)
        val worker = Thread({
            try {
                val path = downloadBlocking(context, trimmed, targetName)
                settle { promise.resolve(path) }
            } catch (error: Throwable) {
                Log.e(TAG, "downloadApk failed", error)
                rejectSafely(
                    promise,
                    (error as? UpdateFailure)?.code ?: "E_UPDATE_DOWNLOAD",
                    (error as? UpdateFailure)?.message ?: "下载更新失败，请检查网络后重试"
                )
            } finally {
                downloading.set(false)
            }
        }, "WallflowUpdateDownload")
        worker.isDaemon = true
        worker.start()
    }

    /**
     * The blocking half of [downloadApk]. Every exception is either an
     * [UpdateFailure] carrying the message JS shows, or an [IOException] /
     * [Throwable] that the worker maps to the generic network message.
     *
     * Bytes go to `<name>.part`; only a file that passed the size + `PK`
     * validation replaces the previous APK, so a failed attempt never destroys
     * a good download that is still waiting for the user's permission.
     */
    private fun downloadBlocking(
        context: ReactApplicationContext,
        url: String,
        fileName: String
    ): String {
        val directory = File(context.cacheDir, UPDATES_FOLDER)
        if (!directory.exists() && !directory.mkdirs()) {
            throw UpdateFailure("E_UPDATE_STORAGE", "无法创建更新目录")
        }
        val target = File(directory, fileName)
        val partial = File(directory, "$fileName.part")
        deleteQuietly(partial)

        var connection: HttpURLConnection? = null
        try {
            val active = openConnection(url)
            connection = active
            val response = active.responseCode
            if (response != HttpURLConnection.HTTP_OK) {
                throw UpdateFailure("E_UPDATE_HTTP", "服务器返回 $response，无法下载更新")
            }
            val total = active.contentLengthLong
            var downloaded = 0L
            var lastEmit = 0L
            val buffer = ByteArray(BUFFER_BYTES)

            active.inputStream.use { input ->
                FileOutputStream(partial).use { output ->
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        if (read == 0) continue
                        output.write(buffer, 0, read)
                        downloaded += read

                        val now = System.currentTimeMillis()
                        if (now - lastEmit >= PROGRESS_INTERVAL_MS) {
                            lastEmit = now
                            emitProgress(context, downloaded, total)
                        }
                    }
                    output.flush()
                    // Make sure the bytes reach disk before the installer reads them.
                    try {
                        output.fd.sync()
                    } catch (error: IOException) {
                        Log.w(TAG, "could not sync the update APK", error)
                    }
                }
            }

            if (total > 0L && downloaded != total) {
                throw UpdateFailure("E_UPDATE_INCOMPLETE", "下载的安装包不完整，请重试")
            }
            if (downloaded < MIN_APK_BYTES) {
                throw UpdateFailure("E_UPDATE_INVALID", "下载的文件不是有效的安装包")
            }
            if (!looksLikeApk(partial)) {
                throw UpdateFailure("E_UPDATE_INVALID", "下载的文件不是有效的安装包")
            }

            // Replace the old APK only now that the new one is proven good.
            deleteQuietly(target)
            if (!partial.renameTo(target)) {
                throw UpdateFailure("E_UPDATE_STORAGE", "无法保存安装包，请重试")
            }

            // The final event: always 100 %, even when Content-Length was absent.
            val finalTotal = if (total > 0L) total else downloaded
            emitProgress(context, downloaded, finalTotal)
            return target.absolutePath
        } catch (error: UpdateFailure) {
            deleteQuietly(partial)
            throw error
        } catch (error: IOException) {
            deleteQuietly(partial)
            throw UpdateFailure("E_UPDATE_NETWORK", "下载更新失败，请检查网络后重试")
        } catch (error: Throwable) {
            deleteQuietly(partial)
            throw UpdateFailure("E_UPDATE_DOWNLOAD", "下载更新失败，请检查网络后重试")
        } finally {
            try {
                connection?.disconnect()
            } catch (error: Throwable) {
                Log.w(TAG, "could not disconnect the update download", error)
            }
        }
    }

    /** Opens [url] as a GET that follows redirects and carries an app UA. */
    private fun openConnection(url: String): HttpURLConnection {
        val connection = try {
            URL(url).openConnection() as? HttpURLConnection
        } catch (error: Exception) {
            null
        } ?: throw UpdateFailure("E_UPDATE_URL", "下载地址无效")

        connection.requestMethod = "GET"
        connection.connectTimeout = CONNECT_TIMEOUT_MS
        connection.readTimeout = READ_TIMEOUT_MS
        connection.instanceFollowRedirects = true
        connection.useCaches = false
        connection.setRequestProperty(
            "Accept",
            "$MIME_APK, application/octet-stream, */*"
        )
        connection.setRequestProperty("User-Agent", "WallFlow-Android-Updater/1.0")
        connection.connect()
        return connection
    }

    /* -------------------------------------------------------------- install */

    /**
     * Hands [path] to the system package installer.
     *
     * - Invalid path / file / APK bytes → reject (never resolve "needs
     *   permission" for a file the installer would refuse anyway).
     * - API 26+ without the per-app grant → open the "Install unknown apps"
     *   page for this package and resolve `{ needsPermission: true }`.
     * - Otherwise → start `ACTION_VIEW` on a FileProvider `content://` URI
     *   with `application/vnd.android.package-archive`, granting read access,
     *   and resolve `{ needsPermission: false }`. The system installer then
     *   shows its own confirmation; this method does not wait for it.
     *
     * Never throws: every Throwable is rejected with a short Chinese message.
     */
    fun installApk(
        context: ReactApplicationContext,
        path: String,
        promise: Promise
    ) {
        try {
            val trimmed = path.trim()
            if (trimmed.isEmpty()) {
                rejectSafely(promise, "E_UPDATE_PATH", "安装包路径为空")
                return
            }
            val file = File(trimmed)
            if (!file.isFile) {
                rejectSafely(promise, "E_UPDATE_PATH", "安装包不存在，请重新下载")
                return
            }
            if (!looksLikeApk(file)) {
                rejectSafely(promise, "E_UPDATE_INVALID", "下载的安装包无效，请重新下载")
                return
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                !context.packageManager.canRequestPackageInstalls()
            ) {
                // The user has not allowed this app to install packages yet.
                // Send them to the one-time switch and tell JS to explain it.
                if (!startPermissionSettings(context)) {
                    rejectSafely(
                        promise,
                        "E_UPDATE_PERMISSION",
                        "无法打开安装权限设置，请到系统设置中允许安装未知应用"
                    )
                    return
                }
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("needsPermission", true)
                })
                return
            }

            val uri = try {
                FileProvider.getUriForFile(
                    context,
                    "${context.packageName}.fileprovider",
                    file
                )
            } catch (error: IllegalArgumentException) {
                Log.e(TAG, "could not build the update FileProvider URI", error)
                rejectSafely(promise, "E_UPDATE_PROVIDER", "无法提供安装包，请重试")
                return
            }

            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, MIME_APK)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (!startIntent(context, intent)) {
                rejectSafely(promise, "E_UPDATE_NO_INSTALLER", "没有可用的安装程序")
                return
            }
            promise.resolve(Arguments.createMap().apply {
                putBoolean("needsPermission", false)
            })
        } catch (error: Throwable) {
            Log.e(TAG, "installApk failed", error)
            rejectSafely(promise, "E_UPDATE_INSTALL", "无法安装更新，请重试")
        }
    }

    /**
     * Opens the per-app "Install unknown apps" page, for the 允许安装 button.
     * Resolves `true` when the settings screen was started, `false` on API < 26
     * (nothing to grant) or when no settings activity could be opened. Never
     * rejects.
     */
    fun openPermissionSettings(
        context: ReactApplicationContext,
        promise: Promise
    ) {
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                promise.resolve(false)
                return
            }
            promise.resolve(startPermissionSettings(context))
        } catch (error: Throwable) {
            Log.e(TAG, "openInstallPermissionSettings failed", error)
            settle { promise.resolve(false) }
        }
    }

    /**
     * Starts `ACTION_MANAGE_UNKNOWN_APP_SOURCES` for our package. Some OEM
     * builds do not export that screen; the app's own details page is the
     * fallback, because that is where the same switch lives there. Returns
     * whether a settings activity was started.
     */
    private fun startPermissionSettings(context: ReactApplicationContext): Boolean {
        val packageUri = Uri.parse("package:${context.packageName}")
        val manage = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, packageUri)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (startIntent(context, manage)) return true

        val details = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, packageUri)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return startIntent(context, details)
    }

    /**
     * Starts [intent] from the foreground Activity when there is one (some OEM
     * dialogs resolve better with an Activity context), else from the
     * application context. `FLAG_ACTIVITY_NEW_TASK` is already on every intent
     * this object starts. Returns `false` only when no activity can handle it.
     */
    private fun startIntent(context: ReactApplicationContext, intent: Intent): Boolean {
        return try {
            val activity = context.currentActivity
            if (activity != null) {
                activity.startActivity(intent)
            } else {
                context.startActivity(intent)
            }
            true
        } catch (error: ActivityNotFoundException) {
            Log.w(TAG, "no activity for ${intent.action}", error)
            false
        } catch (error: Throwable) {
            Log.w(TAG, "could not start ${intent.action}", error)
            false
        }
    }

    /* --------------------------------------------------------------- helpers */

    /**
     * True for a file that is at least [MIN_APK_BYTES] and begins with `PK`
     * (the local-file header every APK / ZIP starts with).
     */
    private fun looksLikeApk(file: File): Boolean {
        if (!file.isFile || file.length() < MIN_APK_BYTES) return false
        return try {
            FileInputStream(file).use { input ->
                val header = ByteArray(2)
                input.read(header) == 2 &&
                    header[0] == 'P'.code.toByte() &&
                    header[1] == 'K'.code.toByte()
            }
        } catch (error: IOException) {
            Log.w(TAG, "could not read the update APK header", error)
            false
        }
    }

    /**
     * A flat, safe file name: no directories, no traversal, always `.apk`.
     * `fileName` comes from JS, so it is treated as untrusted input.
     */
    private fun safeFileName(fileName: String): String {
        val base = fileName
            .substringAfterLast('/')
            .substringAfterLast('\\')
            .replace(Regex("[^A-Za-z0-9._-]"), "_")
            .trimStart('.')
        val chosen = if (base.isEmpty()) FALLBACK_FILE_NAME else base.take(80)
        return if (chosen.lowercase().endsWith(".apk")) chosen else "$chosen.apk"
    }

    /** Emits one progress event; the payload matches `UpdateProgressEvent` in JS. */
    private fun emitProgress(
        context: ReactApplicationContext,
        downloaded: Long,
        total: Long
    ) {
        val percent = if (total > 0L) {
            (downloaded.toDouble() * 100.0 / total.toDouble()).coerceIn(0.0, 100.0)
        } else {
            0.0
        }
        try {
            if (!context.hasActiveReactInstance()) return
            val payload = Arguments.createMap().apply {
                putDouble("percent", Math.round(percent * 10.0) / 10.0)
                putDouble("downloaded", downloaded.toDouble())
                putDouble("total", total.coerceAtLeast(0L).toDouble())
            }
            context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                ?.emit(EVENT_UPDATE_PROGRESS, payload)
        } catch (error: Throwable) {
            // A reload can tear the emitter down mid-download; the download itself
            // is still useful, so the event is simply skipped.
            Log.w(TAG, "could not emit $EVENT_UPDATE_PROGRESS", error)
        }
    }

    private fun deleteQuietly(file: File) {
        try {
            if (file.exists() && !file.delete()) {
                Log.w(TAG, "could not delete ${file.name}")
            }
        } catch (error: Throwable) {
            Log.w(TAG, "could not delete ${file.name}", error)
        }
    }

    /**
     * Settles a promise that is answered from a background thread / after a
     * reload may have torn the bridge down. A late answer is not an error.
     */
    private fun settle(block: () -> Unit) {
        try {
            block()
        } catch (error: Throwable) {
            Log.w(TAG, "could not settle the update promise", error)
        }
    }

    private fun rejectSafely(promise: Promise, code: String, message: String) {
        try {
            promise.reject(code, message)
        } catch (error: Throwable) {
            Log.w(TAG, "could not reject the update promise", error)
        }
    }

    /** A failure whose [message] is already the short Chinese text JS shows. */
    private class UpdateFailure(val code: String, message: String) : Exception(message)
}
