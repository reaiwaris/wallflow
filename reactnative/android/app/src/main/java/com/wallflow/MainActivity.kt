package com.wallflow

import android.os.Bundle
import android.util.Log
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.ReactApplication
import com.facebook.react.defaults.DefaultReactActivityDelegate

class MainActivity : ReactActivity() {

  /**
   * Returns the name of the main component registered from JavaScript. This is used to schedule
   * rendering of the component.
   */
  override fun getMainComponentName(): String = "WallFlow"

  /**
   * Returns the instance of the [ReactActivityDelegate].
   */
  override fun createReactActivityDelegate(): ReactActivityDelegate =
      DefaultReactActivityDelegate(this, mainComponentName)

  /**
   * Ensure the schedule owner is running as soon as the UI exists.
   *
   * The rules are persisted in `wallflow_rules`, so the answer to "should the
   * foreground service run?" is readable here without React Native: whenever at
   * least one rule is active, `WallflowService.ensureRunning` starts it with
   * `startForegroundService` (the app is visible, so API 31+ allows it). A
   * `ForegroundServiceStartNotAllowedException` cannot normally happen from a
   * visible activity and is caught inside the service anyway.
   *
   * This is deliberately in `onCreate` as well as [onStart]: `onCreate` is the
   * earliest point at which the activity exists — including a cold start from
   * the launcher, a notification or `WallflowService`'s own content intent — so
   * the keeper is up before the first frame, and the redundant [onStart] call is
   * a no-op when it already is.
   */
  override fun onCreate(savedInstanceState: Bundle?) {
    // A broken / half-initialised React Native host must not take the activity
    // (and therefore the app) down. The wallflow schedule is repaired below
    // regardless: it does not need the bridge.
    if (!reactHostAvailable()) {
      Log.e(TAG, "the React host is not available; starting the rule service anyway")
    }
    try {
      super.onCreate(savedInstanceState)
    } catch (error: Throwable) {
      Log.e(TAG, "React Native could not create the activity", error)
      WallflowCrashLog.record(this, error, "MainActivity.onCreate")
    }
    ensureRuleService()
  }

  /**
   * Every foreground visit repairs the native side of the schedule.
   *
   * A visible activity is the one moment Android is guaranteed to allow a
   * foreground service to be started on API 31+, so this is where
   * `WallflowService` (the service that owns the 15 s rule tick) is (re)started —
   * even when nothing in the UI changed and the JS `syncRules` push therefore
   * schedules nothing new. It also runs one catch-up tick, re-arms any alarm
   * Android dropped while the process was dead, and logs the resulting
   * `scheduled N rules, next at …` line.
   *
   * JS still owns the payload (it pushes the rule set through `syncRules` on
   * start, on every rule change and after toggling a rule); this call only makes
   * the native state self-healing. It must never take the activity down, so it
   * is fully wrapped.
   */
  override fun onStart() {
    try {
      super.onStart()
    } catch (error: Throwable) {
      // A React delegate that failed onCreate leaves mReactDelegate null; the
      // resulting NPE on resume must not crash the app.
      Log.e(TAG, "React Native onStart failed", error)
      WallflowCrashLog.record(this, error, "MainActivity.onStart")
    }
    try {
      RuleScheduler.onAppForeground(this)
    } catch (error: Throwable) {
      Log.e("WallflowRule", "could not sync the native schedule on start", error)
    }
  }

  override fun onResume() {
    try {
      super.onResume()
    } catch (error: Throwable) {
      // Same guard as onStart: a torn-down RN instance must not kill the app.
      Log.e(TAG, "React Native onResume failed", error)
      WallflowCrashLog.record(this, error, "MainActivity.onResume")
    }
  }

  override fun onPause() {
    try {
      super.onPause()
    } catch (error: Throwable) {
      Log.e(TAG, "React Native onPause failed", error)
      WallflowCrashLog.record(this, error, "MainActivity.onPause")
    }
  }

  override fun onDestroy() {
    try {
      super.onDestroy()
    } catch (error: Throwable) {
      Log.e(TAG, "React Native onDestroy failed", error)
      WallflowCrashLog.record(this, error, "MainActivity.onDestroy")
    }
  }

  /** True when the application really is a React host that can be used. */
  private fun reactHostAvailable(): Boolean {
    return try {
      val app = application
      app is ReactApplication && app.reactHost != null
    } catch (error: Throwable) {
      Log.e(TAG, "could not read the React host", error)
      false
    }
  }

  /** Start the keeper when a rule is persisted; never throws into the activity. */
  private fun ensureRuleService() {
    try {
      WallflowService.ensureRunning(this)
    } catch (error: Throwable) {
      Log.e("WallflowRule", "could not ensure the rule service on create", error)
      WallflowCrashLog.record(this, error, "MainActivity.ensureRuleService")
    }
  }

  private companion object {
    private const val TAG = "WallflowActivity"
  }
}
