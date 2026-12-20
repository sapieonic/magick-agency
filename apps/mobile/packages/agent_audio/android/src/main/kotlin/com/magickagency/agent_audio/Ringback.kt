package com.magickagency.agent_audio

import kotlin.math.PI
import kotlin.math.floor
import kotlin.math.min
import kotlin.math.sin

/**
 * The ringback tone the agent hears while the customer's phone rings on a soft-phone call:
 * 400 + 450 Hz, 0.4 s on, 0.2 s off, 0.4 s on, 2.0 s off, 12 ms linear edges, peak 0.12 of
 * full scale. A line-for-line port of the Dart reference `lib/src/tone/ringback.dart`, which
 * documents the formula; `RingbackTest.kt` asserts the same golden vectors as the Dart test.
 *
 * Each instance is owned by one playback thread: [VoiceEngine.playbackLoop] calls [process] on
 * every frame it pops from the jitter buffer, and [RingbackPlayer]'s thread calls [mix] on every
 * frame it writes with no call engine (AS25), both at the wire rate. No allocation.
 */
internal class Ringback(private val sampleRate: Int) {
    /** The index of the next sample to mix. */
    var position = 0L
        private set

    fun reset() {
        position = 0L
    }

    /** Adds the next [count] samples of the tone to [frame], saturating, and advances. */
    fun mix(frame: ShortArray, count: Int = frame.size) {
        for (i in 0 until count) {
            val s = frame[i] + sample(position + i, sampleRate)
            frame[i] = (if (s > 32767) 32767 else if (s < -32768) -32768 else s).toShort()
        }
        position += count
    }

    /** One popped playout frame: mixes while [on]; otherwise rewinds, so the next ring starts
     * at the top of the cadence. */
    fun process(frame: ShortArray, on: Boolean) {
        if (on) mix(frame) else reset()
    }

    companion object {
        const val LOW_HZ = 400
        const val HIGH_HZ = 450
        const val ON1_MS = 400
        const val OFF1_MS = 200
        const val ON2_MS = 400
        const val OFF2_MS = 2000
        const val CYCLE_MS = ON1_MS + OFF1_MS + ON2_MS + OFF2_MS
        const val EDGE_MS = 12
        const val PEAK = 0.12
        const val AMPLITUDE = PEAK * 32767

        /** Sample [index] of the tone (counted from the start of the first ring). */
        fun sample(index: Long, sampleRate: Int): Int {
            val on1 = ON1_MS * sampleRate / 1000
            val gap = OFF1_MS * sampleRate / 1000
            val on2 = ON2_MS * sampleRate / 1000
            val cycle = CYCLE_MS * sampleRate / 1000
            val edge = EDGE_MS * sampleRate / 1000

            val p = (index % cycle).toInt()
            val k: Int
            val length: Int
            if (p < on1) {
                k = p
                length = on1
            } else if (p >= on1 + gap && p < on1 + gap + on2) {
                k = p - on1 - gap
                length = on2
            } else {
                return 0
            }
            val envelope = min(k, min(length - k, edge))
            if (envelope == 0) return 0

            val a = 2 * PI * ((LOW_HZ * index) % sampleRate) / sampleRate
            val b = 2 * PI * ((HIGH_HZ * index) % sampleRate) / sampleRate
            val amp = AMPLITUDE * envelope / edge
            val v = amp * (sin(a) + sin(b)) * 0.5
            return floor(v + 0.5).toInt()
        }
    }
}

/** What [EngineSlot] drives: [VoiceEngine] in the plugin, a fake in `RingbackTest.kt`. */
internal interface CallEngine {
    /** Mix the ringback tone into playout (a soft-phone call that is ringing). */
    var ringback: Boolean

    /** Play the inbound chime once, from its start ([Chime]). Any thread. */
    fun playChime()

    /** Opens the devices and starts, or throws [EngineException]. */
    fun start(loopback: Loopback?)

    /** Idempotent. */
    fun stop()
}

/**
 * Playout of the ringback alone, with no call engine: the agent's own power dial ringing hidden
 * for them while the engine is only prepared (AS25). [RingbackPlayer] in the plugin (an
 * `AudioTrack` and a thread: no `AudioRecord`, no effects, no proximity lock), a fake in
 * `RingbackTest.kt`.
 */
internal interface TonePlayer {
    /** Opens the output and starts the tone from the top of its cadence, or throws [EngineException]. */
    fun start()

    /** Idempotent. Returns once the output is released. */
    fun stop()

    /** False once its output failed on its own (a write error): stopped, it may start afresh. */
    val alive: Boolean
}

/**
 * The plugin's running engine, its ringback request and a chime not yet played. Every engine
 * the plugin starts or stops goes through here, so the requests' rules hold for each one (and
 * `RingbackTest.kt` and `ChimeTest.kt` check them): Dart may ask before the engine runs, and the
 * engine started at arm rings (or chimes); the requests outlive an engine restart after a device
 * error and a loopback test; `stop` and the plugin detaching clear them, even with no engine
 * running; a loopback test never rings or chimes. A chime is one-shot: once handed to an engine
 * it is that engine's, and a restart does not play it again. Main thread only, except [engine],
 * which the downlink queue also reads.
 *
 * With no engine running, a ringback asked for while the plugin is prepared (`idle`) plays on its
 * own [TonePlayer] from [newTone] (AS25). That player is stopped before anything else: before a
 * call engine (or a loopback test) starts, and on every stop, so it never plays beside a call's
 * audio, and the microphone is never opened for it.
 */
internal class EngineSlot<E : CallEngine>(private val newTone: () -> TonePlayer? = { null }) {
    @Volatile var engine: E? = null
        private set

    var ringbackWanted = false
        private set

    /** `playChime` arrived with no call engine running: the next call engine plays it. */
    var chimePending = false
        private set

    private var loopback = false

    /** The ringback playing with no engine (AS25), or null. */
    var tone: TonePlayer? = null
        private set

    /**
     * A call's audio has been asked for ([armRequested]) and not stopped since: the arm may have
     * failed (no permission, the microphone busy with a cellular call) and left the plugin
     * prepared, but this is a call's ring, never the waiting one, so nothing plays alone.
     */
    var callSetUp = false
        private set

    /** `armMicrophone` arrived: a call is being set up. A ringback playing alone stops at once,
     * before anything of the call (its permission check included) can fail. */
    fun armRequested() {
        callSetUp = true
        stopTone()
    }

    /** Starts [e] with the requests applied. If [CallEngine.start] throws, the slot stays empty.
     * A ringback playing on its own stops first, before the call's devices open. */
    fun start(e: E, loopback: Loopback?) {
        check(engine == null) { "an engine is already running" }
        stopTone()
        e.ringback = ringbackWanted && loopback == null
        e.start(loopback)
        this.loopback = loopback != null
        engine = e
        if (chimePending && loopback == null) {
            chimePending = false
            e.playChime()
        }
    }

    /** `playChime`: the running call engine plays it now; otherwise the next one does. */
    fun playChime() {
        val e = engine
        if (e != null && !loopback) e.playChime() else chimePending = true
    }

    /**
     * `setRingback`: kept until a stop that does not keep it, so a later engine gets it too. With
     * no engine running, [idle] (the plugin prepared) and no call set up ([callSetUp]), it plays now on its own
     * [TonePlayer]; asked for again while it plays, nothing changes. If the player cannot start,
     * the exception is thrown and nothing plays.
     */
    fun setRingback(on: Boolean, idle: Boolean = false) {
        ringbackWanted = on
        // A ring turned off (the dial's close): the next one may restart a dying player again.
        if (!on) toneRestarts = 0
        val e = engine
        if (e != null) {
            e.ringback = on && !loopback
            return
        }
        if (!on || !idle || callSetUp) {
            stopTone()
            return
        }
        // A player whose output died on its own is replaced, so the next ask plays again.
        if (tone?.alive == false) stopTone()
        if (tone == null) tone = newTone()?.also { it.start() }
    }

    /** Restarts of a dying player since the ring was last turned off ([toneDied]). */
    var toneRestarts = 0
        private set

    /**
     * The player [t]'s output died on its own (a write failed), reported on the main thread. If
     * it is still the one playing and the ring is still wanted with no call set up, a fresh
     * player starts, at most [MAX_TONE_RESTARTS] times per ring (until `setRingback(false)` or a
     * stop), so a device that keeps failing does not spin; past that, nothing plays until the
     * next ring. A stale report (a player already stopped or replaced) changes nothing. A fresh
     * player that cannot start throws, and nothing plays.
     */
    fun toneDied(t: TonePlayer) {
        if (tone !== t) return
        stopTone()
        if (!ringbackWanted || engine != null || callSetUp || toneRestarts >= MAX_TONE_RESTARTS) return
        toneRestarts++
        tone = newTone()?.also { it.start() }
    }

    private fun stopTone() {
        val t = tone ?: return
        tone = null
        t.stop()
    }

    /**
     * Stops the engine, if one runs, and returns it. [keepRingback]: true for a restart after a
     * device error or the end of a loopback test; false for `stop` and the plugin detaching
     * (the call is over, so the next one starts silent).
     */
    fun stop(keepRingback: Boolean): E? {
        stopTone()
        if (!keepRingback) {
            callSetUp = false
            toneRestarts = 0
            ringbackWanted = false
            chimePending = false
        }
        val e = engine ?: return null
        engine = null
        loopback = false
        e.stop()
        return e
    }

    companion object {
        /** Restarts of a dying player per ring ([toneDied]). */
        const val MAX_TONE_RESTARTS = 1
    }
}
