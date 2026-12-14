package com.wallflow

import android.app.Application
import android.content.Context
import android.os.Process
import android.util.Log
import com.facebook.react.PackageList
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative
import com.facebook.react.defaults.DefaultReactHost.getDefaultReactHost
import java.io.PrintWriter
import java.io.StringWriter

class MainApplication : Application(), ReactApplication {

  override val reactHost: ReactHost by lazy {
    getDefaultReactHost(
      context = applicationContext,
      packageList =
        PackageList(this).packages.apply {
              add(WallpaperPackage())
          // Packages that cannot be autolinked yet can be added manually here, for example:
          // add(MyReactNativePackage())
        },
    )
  }

  override fun onCreate() {
    super.onCreate()
    // Install the crash breadcrumb before anything else in the process can
    // throw: an uncaught exception anywhere — React Native, a wallpaper
    // service, a broadcast receiver — writes its message to the
    // `wallflow_crash` SharedPreferences before the process dies, so the
    // self-check screen can explain the previous 闪退.
    WallflowCrashLog.install(this)

    // Restore the alarm schedule *before* React Native is up.
    //
    // JS pushes the rule set through `WallpaperModule.syncRules` on every start,
    // but it can only do that once the bridge is alive — and a process that was
    // killed, or an app that was force-stopped (which drops every alarm), needs
    // its alarms back even if the UI is never opened. `RuleScheduler.onAppStart`
    // re-arms every persisted rule from SharedPreferences, re-arms an alarm the
    // OS dropped, starts the keep-alive service when a rule is active and logs
    // `scheduled N rules, next at …`.
    //
    // It runs off the main thread so reading the prefs can never delay the first
    // frame; a background-start refusal of the foreground service is expected
    // and handled inside the scheduler (the next foreground visit retries).
    restoreSchedule()
    loadReactNative(this)
    // React Native may install its own default handler while it boots; wrap it
    // again so a later uncaught exception is still breadcrumbed. This is a
    // no-op when our handler is already the outermost one.
    WallflowCrashLog.install(this)
  }

  /** Re-arm the persisted rules off the main thread; never throws into startup. */
  private fun restoreSchedule() {
    val starter = Thread {
      try {
        RuleScheduler.onAppStart(applicationContext)
      } catch (error: Throwable) {
        Log.e("WallflowRule", "could not restore the schedule at app start", error)
        WallflowCrashLog.record(applicationContext, error, "MainApplication.restoreSchedule")
      }
    }
    starter.name = "wallflow-app-start"
    starter.isDaemon = true
    try {
      starter.start()
    } catch (error: Throwable) {
      // A process that cannot create a thread (an OOM) must still be able to
      // start the UI; the next foreground visit restores the schedule.
      Log.e("WallflowRule", "could not start the schedule restore thread", error)
      WallflowCrashLog.record(applicationContext, error, "MainApplication.restoreSchedule.start")
    }
  }
}

/**
 * The last uncaught / recovered exception, persisted where the self-check screen
 * can read it after the process is gone.
 *
 * The fatal path is installed as the process's default uncaught-exception
 * handler. It writes the breadcrumb **synchronously** (`commit()`, not
 * `apply()`): the previous handler kills the process immediately after this
 * returns, and an asynchronous disk write would be lost — exactly in the case
 * the breadcrumb exists for. Recovered failures (a wallpaper engine that
 * degraded to a static frame) are written with `apply()`.
 *
 * The file is deliberately tiny and self-contained: it must be writable from a
 * dying process without depending on React Native, the rule scheduler or any
 * other subsystem.
 */
object WallflowCrashLog {

  /** The SharedPreferences file the self-check screen reads through `getLastCrash`. */
  const val PREFS_NAME = "wallflow_crash"

  private const val KEY_MESSAGE = "message"
  private const val KEY_AT = "at"
  private const val KEY_THREAD = "thread"
  private const val KEY_STACK = "stack"
  private const val KEY_FATAL = "fatal"

  /** Keep a pathological stack trace bounded; the message is always kept whole. */
  private const val MAX_STACK_CHARS = 16_000

  /** The handler this object installed last; used to avoid wrapping itself twice. */
  @Volatile
  private var installedHandler: Thread.UncaughtExceptionHandler? = null

  /** One crash breadcrumb. */
  data class CrashInfo(
    val message: String,
    val at: Long,
    val thread: String,
    val stack: String,
    val fatal: Boolean
  )

  /**
   * Install (or re-install) the process-wide uncaught-exception handler.
   *
   * A previous handler — Android's own `RuntimeInit` handler, or the one React
   * Native installs while it boots — is always delegated to, so the process
   * still dies exactly as it would have. Installing twice is safe: when the
   * current handler is already ours this is a no-op, which is what lets
   * [MainApplication] install before and after `loadReactNative`.
   */
  fun install(context: Context) {
    val appContext = context.applicationContext
    synchronized(this) {
      val current = Thread.getDefaultUncaughtExceptionHandler()
      if (current === installedHandler) return

      val previous = current
      val handler = Thread.UncaughtExceptionHandler { thread, error ->
        try {
          record(appContext, error, "uncaught:${thread.name}", fatal = true)
        } catch (breadcrumbError: Throwable) {
          // Never let the breadcrumb itself replace the real crash.
          Log.e("WallflowCrash", "could not record the uncaught exception", breadcrumbError)
        }
        try {
          previous?.uncaughtException(thread, error)
        } catch (delegateError: Throwable) {
          Log.e("WallflowCrash", "the previous crash handler failed", delegateError)
          // No usable handler left: still make sure the process dies instead of
          // leaving a half-dead app on screen.
          Process.killProcess(Process.myPid())
        }
      }
      installedHandler = handler
      try {
        Thread.setDefaultUncaughtExceptionHandler(handler)
      } catch (error: Throwable) {
        // A security manager / unusual runtime can refuse; the previous handler
        // then stays in place instead of breaking application startup.
        installedHandler = null
        Log.e("WallflowCrash", "could not install the crash handler", error)
      }
    }
  }

  /**
   * Persist [error] as the last crash. [where] names the subsystem for logs and
   * is folded into the stored thread line; [fatal] selects `commit()` (the
   * process is about to die) over `apply()`.
   */
  fun record(context: Context, error: Throwable, where: String, fatal: Boolean = false) {
    try {
      val appContext = context.applicationContext
      val message = describe(error)
      val preferences = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      val editor = preferences.edit()
        .putString(KEY_MESSAGE, message)
        .putLong(KEY_AT, System.currentTimeMillis())
        .putString(KEY_THREAD, where)
        .putString(KEY_STACK, stackTrace(error))
        .putBoolean(KEY_FATAL, fatal)
      if (fatal) {
        editor.commit()
      } else {
        editor.apply()
      }
      Log.e("WallflowCrash", "recorded crash at $where: $message", error)
    } catch (breadcrumbError: Throwable) {
      // Reading/writing prefs can fail in a dying process; never mask the crash.
      Log.e("WallflowCrash", "could not persist the crash breadcrumb", breadcrumbError)
    }
  }

  /** The last recorded crash, or null when nothing was ever recorded. */
  fun read(context: Context): CrashInfo? {
    return try {
      val preferences = context.applicationContext
        .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      val message = preferences.getString(KEY_MESSAGE, null)?.trim().orEmpty()
      if (message.isEmpty()) return null
      CrashInfo(
        message = message,
        at = preferences.getLong(KEY_AT, 0L),
        thread = preferences.getString(KEY_THREAD, "").orEmpty(),
        stack = preferences.getString(KEY_STACK, "").orEmpty(),
        fatal = preferences.getBoolean(KEY_FATAL, false)
      )
    } catch (error: Throwable) {
      Log.e("WallflowCrash", "could not read the crash breadcrumb", error)
      null
    }
  }

  /** The one-line reason: the exception message, or its type when it has none. */
  private fun describe(error: Throwable): String {
    val detail = error.message?.trim().orEmpty()
    return if (detail.isEmpty()) error.javaClass.simpleName else detail
  }

  /** The full stack trace, bounded so a hostile error cannot fill the prefs. */
  private fun stackTrace(error: Throwable): String {
    return try {
      val writer = StringWriter()
      PrintWriter(writer).use { print -> error.printStackTrace(print) }
      writer.toString().take(MAX_STACK_CHARS)
    } catch (traceError: Throwable) {
      "${error.javaClass.name}: ${error.message.orEmpty()}"
    }
  }
}
