package com.magickagency.agent

import android.app.KeyguardManager
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.os.Bundle
import android.util.Log
import com.magickagency.agent.ring.AnswerSource
import com.magickagency.agent.ring.RingChannel
import com.magickagency.agent.ring.RingCoordinator
import com.magickagency.agent.ring.RingLaunch
import com.magickagency.agent.ring.RingLaunchExtras
import com.magickagency.agent.ring.RingLaunchGate
import com.magickagency.agent.ring.RingLaunchRequest
import com.magickagency.agent.ring.RingLaunchTicketsHolder
import com.magickagency.agent.ring.RingState
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine

class MainActivity : FlutterActivity() {
    /**
     * The window shows over the lock screen only while a ring the agent answered is live, and then
     * while Dart holds it ([RingCoordinator.lockScreenHeld]: the call is on the station until its
     * outcome is saved), so the outcome screen does not fall behind a secure lock screen.
     */
    private val followRing: (RingState) -> Unit = { s ->
        if (s !is RingState.Answering && s !is RingState.Answered && !RingCoordinator.lockScreenHeld) showOverLockScreen(false)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        // A recreated activity (or one relaunched from recents) must not answer again.
        val fresh = savedInstanceState == null && (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0
        // Before FlutterActivity reads the intent (its route, entrypoint and shell flags; SEC141).
        val launch = admit(intent, fresh)
        super.onCreate(savedInstanceState)
        RingCoordinator.addListener(followRing)
        if (fresh) act(launch)
    }

    override fun onNewIntent(intent: Intent) {
        val launch = admit(intent, fresh = true)
        super.onNewIntent(intent)
        setIntent(intent)
        act(launch)
    }

    override fun onDestroy() {
        RingCoordinator.removeListener(followRing)
        super.onDestroy()
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        RingChannel.attach(flutterEngine.dartExecutor.binaryMessenger, this)
    }

    override fun cleanUpFlutterEngine(flutterEngine: FlutterEngine) {
        RingChannel.detach(flutterEngine.dartExecutor.binaryMessenger)
        super.cleanUpFlutterEngine(flutterEngine)
    }

    /**
     * What this launch may do (F28). This activity is exported, so any app can start it with the
     * ring's action and extras: they count only with a live ticket the ring issued for that action
     * and call, used once (SEC140, [RingLaunchGate]). The ring's extras are then taken off the
     * intent, whatever they said. A release build also drops every other extra and any data but an
     * invite link, before Flutter reads them (SEC141).
     */
    private fun admit(intent: Intent, fresh: Boolean): RingLaunch {
        val request = try {
            RingLaunchRequest(
                action = intent.action,
                ring = intent.getBooleanExtra(RingLaunchExtras.EXTRA_RING, false),
                stopRinging = intent.getBooleanExtra(RingLaunchExtras.EXTRA_STOP_RINGING, false),
                callId = intent.getStringExtra(RingLaunchExtras.EXTRA_CALL_ID),
                ticket = intent.getStringExtra(RingLaunchExtras.EXTRA_TICKET),
            )
        } catch (e: RuntimeException) {
            // Extras that do not unparcel (a class this app does not have): nothing from the ring.
            null
        }
        sanitise(intent)
        if (request == null || !fresh) return RingLaunch.Open
        val launch = RingLaunchGate.admit(request, RingLaunchTicketsHolder.get(this), System.currentTimeMillis())
        if (launch == RingLaunch.Open && (request.ring || request.stopRinging)) {
            // No ids: a forged launch's are not ours to log, and a stale tap's tell nothing.
            Log.w(TAG, "Ignored a ring launch without a live ticket")
        }
        return launch
    }

    private fun sanitise(intent: Intent) {
        val release = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) == 0
        try {
            if (release) intent.replaceExtras(null as Bundle?) else RingLaunchExtras.ALL.forEach(intent::removeExtra)
        } catch (e: RuntimeException) {
            intent.replaceExtras(null as Bundle?)
        }
        val data = intent.data
        if (release && data != null && !LaunchRules.keepsData(data.scheme, data.path)) intent.data = null
        if (intent.action in RING_ACTIONS) intent.action = Intent.ACTION_MAIN
    }

    private fun act(launch: RingLaunch) {
        when (launch) {
            RingLaunch.StopRinging -> RingCoordinator.stopRingingTapped(this)
            is RingLaunch.Answer -> {
                showOverLockScreen(true)
                // The notification's Answer: native posts `…/ring/answering` and hands the call to
                // Dart (ringAnswered, or pendingAnswer once Dart is up). The offer token is the
                // ring's own; the launch named only the call, and its ticket was for that call.
                RingCoordinator.answer(this, launch.callId, AnswerSource.NOTIFICATION)
            }
            is RingLaunch.Show -> showOverLockScreen(true)
            RingLaunch.Open -> Unit
        }
        // A stale tap (the ring already over) does not keep the window over the lock screen.
        followRing(RingCoordinator.state)
    }

    private fun showOverLockScreen(on: Boolean) {
        setShowWhenLocked(on)
        setTurnScreenOn(on)
        if (on) getSystemService(KeyguardManager::class.java)?.requestDismissKeyguard(this, null)
    }

    private companion object {
        const val TAG = "MagickRing"
        val RING_ACTIONS = setOf(RingLaunchExtras.ACTION_ANSWER, RingLaunchExtras.ACTION_SHOW, RingLaunchExtras.ACTION_STOP_RINGING)
    }
}
