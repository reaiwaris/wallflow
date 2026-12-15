package com.wallflow

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * Restores every persisted rule after the device boots or the app is updated,
 * because the system drops all alarms in both cases. The rules themselves still
 * live in the `wallflow_rules` SharedPreferences file.
 *
 * Restoring the alarms is only half of it: the schedule is owned by the 15 s
 * tick of [WallflowService], so this also starts the keeper. A boot /
 * package-replaced broadcast is one of the situations Android exempts from the
 * background foreground-service start restriction, which is what lets the
 * schedule resume without the user opening the app.
 */
class BootReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action
        if (action != Intent.ACTION_BOOT_COMPLETED && action != Intent.ACTION_MY_PACKAGE_REPLACED) {
            return
        }
        val appContext = context.applicationContext
        try {
            RuleScheduler.reschedulePersisted(appContext)
        } catch (error: Throwable) {
            Log.e("WallflowRule", "could not restore rules after $action", error)
        }
        try {
            // reschedulePersisted already starts the keeper at its tail; this
            // explicit call makes the "boot must resume the 15 s schedule" rule
            // obvious and is a no-op when the service is already running.
            WallflowService.ensureRunning(appContext)
            RuleRunner.record(
                "service=WallflowService result=boot-restore detail=$action " +
                    "rules=${RuleScheduler.scheduledRules(appContext).size}"
            )
        } catch (error: Throwable) {
            Log.e("WallflowRule", "could not start the rule service after $action", error)
        }
    }
}
