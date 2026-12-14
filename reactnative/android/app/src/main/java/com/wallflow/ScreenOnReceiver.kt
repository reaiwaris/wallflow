package com.wallflow

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import android.util.Log

/**
 * Applies the "每次亮屏切换" / "每次解锁切换" rules natively, so the wallpaper
 * rotates even when the app is backgrounded, swiped away or not running.
 *
 * The class name is accurate again: it handles the display **state**, with three
 * broadcasts, all delivered through [RuleRunner.runScreenEvent] — the same
 * engine the alarm uses:
 *
 *  - `ACTION_SCREEN_OFF` (`screen` / "每次亮屏切换" rules) — the display went
 *    off. The pulse's `t0` is stamped and the wake lock is taken here, on the
 *    receiver's thread, before the work is queued; the job on the dedicated
 *    screen worker then writes the rule's next wallpaper **first**, from the
 *    bitmap the previous pulse pre-decoded ([RuleRunner] keeps at most two
 *    finished, exactly-sized bitmaps), so the switch is one `setBitmap` and
 *    starts at screen-off instead of waiting for the wake. Only after that is
 *    the following image pre-decoded and pre-scaled for the next pulse. The user
 *    sees the new image when the display comes back, and turning it off again
 *    rotates once more. This is the *only* trigger for a `screen` rule. A second
 *    delivery of one pulse (the manifest receiver plus the dynamic one) is
 *    rejected at receipt, but a real lock → unlock → lock cycle is not: a wake
 *    between the two pulses makes the second one a new switch, so a user who
 *    locks and unlocks inside a second still gets a new image. Only the redundant
 *    apply of an image that is already on the wallpaper is skipped.
 *  - `ACTION_SCREEN_ON` — **not** a trigger. While a screen-off apply is still in
 *    flight it only **joins** it (`joined-on-wake total=…ms`) and starts no
 *    second apply; the in-flight write is never aborted, so a fast lock /
 *    unlock cannot cut a ~1 s `setBitmap` short. Otherwise, when the last write
 *    is older than [RuleRunner] `SCREEN_ON_RECOVERY_MS`, it recovers a switch
 *    that never landed, logged as `source=screen-on-fastpath`. A screen-on right
 *    after its screen-off therefore never rotates twice, and merely opening the
 *    app never rotates at all.
 *  - `ACTION_USER_PRESENT` (`unlock` rules) — the user actually unlocked the
 *    device. This is the only trigger for an `unlock` rule.
 *
 * ACTION_SCREEN_OFF is registered in the manifest **and** dynamically by
 * [WallflowService]; the manifest declaration covers a killed process, the
 * dynamic one is the reliable path while the rule keeper runs. ACTION_SCREEN_ON
 * is registered **dynamically only** (it is not a manifest broadcast), next to
 * the SCREEN_OFF registration, because the fastpath only matters while the
 * keeper is alive. ACTION_USER_PRESENT is declared in the manifest (see the
 * registration note in `AndroidManifest.xml`); it is the one action a killed
 * process can still be woken by.
 *
 * Delivery proof
 * --------------
 * Every broadcast this receiver gets — including a second delivery of one pulse
 * and an action that maps to no event — produces exactly one receipt line from
 * [RuleRunner], written on the engine's worker:
 *
 *  - `broadcast action=<action> rules=<n>` — the proof of delivery. When this
 *    line is missing, the broadcast never reached the receiver (force-stop, a
 *    merge / manifest problem); when it says `rules=0`, the pulse arrived but
 *    the persisted rule store is empty.
 *  - `persisted=<json>` (once per process, next to
 *    `persisted-trigger key=… value=… resolved=…`) — the parsed payload of the
 *    first persisted rule, so a trigger stored under a different key than
 *    `trigger` is visible in the transcript instead of only in a debugger.
 *  - `no-match trigger=<trigger> n=<n>` — the broadcast arrived and `n` rules
 *    were parsed, but none of them is an **active** rule of that trigger kind.
 *
 * The receiver's own thread only stamps the receipt, takes `goAsync()`, resolves
 * the action and hands both to [RuleRunner]; reading the rule store, filtering
 * the rules and writing the wallpaper all happen on the engine's worker.
 *
 * Threading contract
 * ------------------
 * `onReceive` runs on the **main thread** and does nothing but take the
 * `goAsync()` handle and enqueue the event: the decode (sampled, see
 * [RuleRunner]) and the `setBitmap` write take seconds and run on the engine's
 * dedicated screen worker — a 15 s service tick can never be queued in front of
 * them. `goAsync()` is taken first and **unconditionally**, so every path —
 * including an unknown action — has a handle that [RuleReceiverGate] finishes
 * exactly once (at the latest after 9.5 s from the main thread, so the broadcast
 * stays inside the platform's 10 s budget).
 *
 * [RuleRunner] enforces the duplicate-pulse guard (250 ms, and only while the
 * display has not been back since the previous pulse) for screen-off, the
 * duplicate gap (2 s) for unlock and the persisted wake slot, so the same pulse
 * delivered through both registration paths (or repeated by an OEM) applies one
 * wallpaper, and it logs "no persisted rules" once when the rule list is empty
 * (the state a force-stop leaves behind).
 *
 * The receiver only covers a live process. When the process was killed around
 * the pulse and an alarm / service restart brings it back while the display is
 * still off, [WallflowService] catches the switch up through
 * [RuleRunner.catchUpScreenOff]; that path is wired to the keeper's start and an
 * interactive display is rejected, so an Activity resume never rotates.
 *
 * `onReceive` never throws.
 */
class ScreenOnReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        // The receipt stamp the engine reports as `t0=` (and as `queueMs=`): it is
        // taken before anything else, so the log proves how long the pulse waited
        // between this broadcast and the `setBitmap` that starts the switch. "The
        // switch is invisible" is exactly this number plus `setBitmapMs`, not the
        // wall-clock gap between two user actions. `RuleRunner.runScreenEvent`
        // takes the screen-off wake lock at this same stamp, before queueing.
        val receivedAt = SystemClock.elapsedRealtime()
        val action = intent.action

        // Take the async handle first: without it the process may be killed as
        // soon as this method returns, before the background worker ran.
        val pending = try {
            goAsync()
        } catch (error: Throwable) {
            Log.e(RuleRunner.TAG, "could not go async for a screen event", error)
            null
        }

        // One gate owns the PendingResult from here on: complete() is idempotent
        // and a no-op when goAsync() failed, so neither an unexpected action nor
        // a throw below can leak the result.
        val gate = RuleReceiverGate(pending, labelFor(action))
        try {
            val event = eventFor(action)
            if (event == null) {
                Log.e(RuleRunner.TAG, "unexpected screen event action $action")
                // Still a real receipt: log its `broadcast action=… rules=…` line
                // on the background worker before finishing, so no delivery is
                // invisible in the transcript.
                RuleRunner.noteUnsupportedScreenBroadcast(context.applicationContext, action) {
                    gate.complete()
                }
                return
            }

            // Enqueue only: runScreenEvent hands the work to the dedicated screen
            // worker, so the decode / wallpaper write never touches the main
            // thread and is never queued behind a service tick. The receipt stamp
            // travels with the pulse; the engine stamps the off session and
            // rejects a duplicate delivery of one pulse (250 ms, no wake in
            // between) before it queues anything. The callback runs on that worker
            // once the event settled.
            //
            // `action` is passed through verbatim: the worker writes the
            // `broadcast action=<action> rules=<n>` receipt line (the proof that
            // the platform delivered this broadcast), reads the persisted rules
            // there and filters them to the active rules whose trigger matches
            // `event.trigger` — `unlock` for ACTION_USER_PRESENT, `screen` for
            // ACTION_SCREEN_OFF. A broadcast with no matching rule is logged as
            // `no-match trigger=<trigger> n=<parsed rules>`.
            try {
                RuleRunner.runScreenEvent(
                    context.applicationContext,
                    event,
                    receivedAt = receivedAt,
                    action = action
                ) {
                    gate.complete()
                }
            } catch (error: Throwable) {
                // The engine caught its own work; this only guards the hand-off.
                Log.e(RuleRunner.TAG, "screen event ${event.trigger} could not start", error)
                gate.complete()
            }
        } catch (error: Throwable) {
            // A receiver must never throw: the OS would count it as a failure.
            Log.e(RuleRunner.TAG, "screen event receiver failed", error)
            gate.complete()
        }
    }

    /**
     * Resolve the broadcast action to the event this receiver may run.
     *
     * The mapping is **action-exact on purpose**, because a trigger is applied
     * by the event it belongs to and by nothing else:
     *
     *  - `ACTION_USER_PRESENT` → [RuleRunner.ScreenEvent.UNLOCK], whose trigger is
     *    `unlock` — the user actually unlocked the device,
     *  - `ACTION_SCREEN_OFF` → [RuleRunner.ScreenEvent.SCREEN_OFF], whose trigger
     *    is `screen` — the display went off,
     *  - `ACTION_SCREEN_ON` → [RuleRunner.ScreenEvent.SCREEN_ON], the recovery
     *    fastpath. It carries the `screen` trigger but is never applied as a rule
     *    trigger by the engine,
     *  - anything else → null, so an unexpected broadcast applies nothing.
     *
     * In particular, a SCREEN_OFF never resolves to the `unlock` trigger and a
     * USER_PRESENT never resolves to `screen`: the two rule kinds cannot be
     * applied by each other's broadcast. `forAction` alone would return the first
     * enum value with a matching action; this list is the receiver's contract,
     * kept in lockstep with the registrations: the manifest declares SCREEN_OFF
     * and USER_PRESENT, and [WallflowService] adds SCREEN_ON dynamically for the
     * recovery fastpath only.
     */
    private fun eventFor(action: String?): RuleRunner.ScreenEvent? = when (action) {
        Intent.ACTION_SCREEN_OFF -> RuleRunner.ScreenEvent.SCREEN_OFF
        Intent.ACTION_USER_PRESENT -> RuleRunner.ScreenEvent.UNLOCK
        Intent.ACTION_SCREEN_ON -> RuleRunner.ScreenEvent.SCREEN_ON
        else -> null
    }

    /** The gate's label: the rule trigger this action maps to, or "unknown". */
    private fun labelFor(action: String?): String = try {
        eventFor(action)?.trigger ?: "unknown"
    } catch (error: Throwable) {
        "unknown"
    }
}
