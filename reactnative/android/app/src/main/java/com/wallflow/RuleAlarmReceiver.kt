package com.wallflow

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Fires the wallpaper write of one rule occurrence while the app is not open.
 *
 * The receiver owns nothing but the broadcast contract: it validates the alarm,
 * asks [WallflowService] to come back (the service owns the schedule and runs a
 * catch-up tick immediately), hands the work to [RuleRunner.applyRule] — the
 * single background entry point — and finishes the pending result exactly once.
 *
 * The direct [RuleRunner.applyRule] call is the fallback half: a foreground
 * service start can be refused (API 31+, e.g. while the device is dozing on an
 * OEM build), but the wallpaper still has to be written. Both halves go through
 * the same idempotent slot gate, so a service tick and this direct apply for the
 * same occurrence apply exactly one wallpaper.
 *
 * Three actions can arrive, all for the same rule:
 *
 *  - [RuleScheduler.ACTION_FIRE] — the primary alarm,
 *  - [RuleScheduler.ACTION_FIRE_BACKUP] — the 15 s backstop of an inexact alarm,
 *  - [RuleScheduler.ACTION_FIRE_RETRY] — the single doze retry [RuleRunner] arms
 *    after a failed apply.
 *
 * [RuleRunner] deduplicates them by the occurrence carried in
 * [RuleScheduler.EXTRA_TRIGGER_AT] and by the trigger's slot key, so a duplicate
 * delivery cannot rotate twice.
 *
 * A `goAsync` receiver must finish inside the platform's ~10 s broadcast budget;
 * the wallpaper write itself may legitimately take longer (the engine holds a
 * 30 s wake lock for it). [RuleReceiverGate] therefore finishes the pending
 * result at 9.5 s and lets the write settle on the worker — the broadcast never
 * ANRs and the process is not killed while the wake lock is held. `onReceive`
 * itself is wrapped so a bad intent can never throw into the framework.
 */
class RuleAlarmReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        try {
            val source = sourceFor(intent.action)
            if (source == null) {
                Log.e(RuleRunner.TAG, "unexpected rule alarm action ${intent.action}")
                return
            }

            // Restore the schedule owner first: even when this particular
            // delivery turns out to be a duplicate, the service must be back so
            // its 15 s tick keeps the following occurrences alive.
            val started = WallflowService.start(context.applicationContext)
            RuleRunner.record(
                "service=WallflowService result=${if (started) "start-requested" else "start-refused"} " +
                    "detail=rule-alarm action=${intent.action}"
            )

            val pending = try {
                goAsync()
            } catch (error: Throwable) {
                Log.e(RuleRunner.TAG, "could not go async for a rule alarm", error)
                null
            }
            val ruleId = intent.getStringExtra(RuleScheduler.EXTRA_RULE_ID).orEmpty()
            val gate = RuleReceiverGate(pending, ruleId)

            if (ruleId.isEmpty()) {
                Log.e(RuleRunner.TAG, "rule alarm without a rule id (action ${intent.action})")
                gate.complete()
                return
            }

            val occurrence = intent.getLongExtra(RuleScheduler.EXTRA_TRIGGER_AT, 0L)
            try {
                RuleRunner.applyRule(
                    context = context.applicationContext,
                    ruleId = ruleId,
                    source = source,
                    occurrence = occurrence
                ) {
                    // Runs on the rule worker once the attempt (and its logging)
                    // settled; the gate makes a late completion a no-op.
                    gate.complete()
                }
            } catch (error: Throwable) {
                // The engine caught its own work; this only guards the hand-off.
                Log.e(RuleRunner.TAG, "rule alarm $ruleId could not start", error)
                gate.complete()
            }
        } catch (error: Throwable) {
            // A receiver must never throw: the OS would count it as a failure.
            Log.e(RuleRunner.TAG, "rule alarm receiver failed", error)
        }
    }

    /** The [RuleRunner] source label of an alarm action, or null when unknown. */
    private fun sourceFor(action: String?): String? = when (action) {
        RuleScheduler.ACTION_FIRE -> RuleRunner.SOURCE_ALARM
        RuleScheduler.ACTION_FIRE_BACKUP -> RuleRunner.SOURCE_BACKSTOP
        RuleScheduler.ACTION_FIRE_RETRY -> RuleRunner.SOURCE_RETRY
        else -> null
    }
}

/**
 * Finishes a `goAsync` [BroadcastReceiver.PendingResult] exactly once, at the
 * latest after [RECEIVER_TIMEOUT_MS] so the broadcast stays inside the
 * platform's 10 s budget.
 *
 * Shared by [RuleAlarmReceiver] and [ScreenOnReceiver]: both hand slow work to
 * [RuleRunner] and must never leave the result open (an unfinished result keeps
 * the process in the foreground-service / broadcast state until the OS kills it)
 * nor finish it twice.
 */
internal class RuleReceiverGate(
    private val pending: BroadcastReceiver.PendingResult?,
    private val ruleId: String
) {
    private val finished = AtomicBoolean(false)
    private val handler = Handler(Looper.getMainLooper())
    private val onTimeout = Runnable {
        if (finished.compareAndSet(false, true)) {
            RuleRunner.record(
                "rule=${ruleId.ifEmpty { "unknown" }} result=timeout " +
                    "detail=receiver-finished-after-${RECEIVER_TIMEOUT_MS}ms"
            )
            try {
                pending?.finish()
            } catch (error: Throwable) {
                Log.e(RuleRunner.TAG, "could not finish the broadcast result", error)
            }
        }
    }

    init {
        // A main-thread handler: finish() is safe from any thread, but the timer
        // must not depend on the worker being free (it is the worker that may be
        // stuck, and that is exactly when this fires).
        handler.postDelayed(onTimeout, RECEIVER_TIMEOUT_MS)
    }

    /** Idempotent: the first of completion / timeout wins, the other is a no-op. */
    fun complete() {
        if (!finished.compareAndSet(false, true)) return
        handler.removeCallbacks(onTimeout)
        try {
            pending?.finish()
        } catch (error: Throwable) {
            Log.e(RuleRunner.TAG, "could not finish the broadcast result", error)
        }
    }

    companion object {
        /** Leaves headroom below the platform's 10 s broadcast limit. */
        private const val RECEIVER_TIMEOUT_MS = 9_500L
    }
}
