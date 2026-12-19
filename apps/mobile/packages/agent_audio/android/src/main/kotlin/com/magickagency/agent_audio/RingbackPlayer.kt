package com.magickagency.agent_audio

import android.media.AudioTrack
import android.os.Process
import android.util.Log

/**
 * The ringback with no call engine (AS25): the agent's own power dial ringing hidden for them
 * while the plugin is only prepared. Playout alone: one [AudioTrack] at the wire rate
 * ([createVoiceTrack], `USAGE_VOICE_COMMUNICATION`, so it takes the route and volume the call
 * will) and one thread writing [Ringback] frames into it. No `AudioRecord`, no effects, no
 * proximity lock, no uplink: nothing here can reach the microphone or the server.
 *
 * The audio mode and focus are the prepared session's ([AudioSessionController.prepare]).
 * [EngineSlot] starts it and stops it before a call engine starts. Created, started and stopped
 * on the main thread. If its output dies on its own, [onDied] tells the plugin, which hands it to
 * [EngineSlot.toneDied] on the main thread to restart (bounded).
 */
internal class RingbackPlayer(
    private val format: WireFormat,
    /** Its thread left on its own (a write failed): called once, on that thread. */
    private val onDied: (RingbackPlayer) -> Unit = {},
) : TonePlayer {
    @Volatile private var running = false

    /** The thread left on its own (a write failed): [EngineSlot] replaces it on the next ask. */
    @Volatile private var died = false

    override val alive: Boolean get() = track != null && !died
    private var track: AudioTrack? = null
    private var thread: Thread? = null

    override fun start() {
        check(track == null) { "ringback already playing" }
        val trk = createVoiceTrack(format)
        try {
            trk.play()
        } catch (e: IllegalStateException) {
            runCatching { trk.release() }
            throw EngineException("device_busy", "Playback could not start: ${e.message}")
        }
        track = trk
        died = false
        running = true
        thread = Thread({ loop(trk) }, "agent-audio-ringback").also { it.start() }
    }

    override fun stop() {
        val trk = track ?: return
        running = false
        // A paused and flushed track returns from a blocking write.
        try {
            trk.pause()
            trk.flush()
        } catch (_: IllegalStateException) {
        }
        thread?.join(JOIN_TIMEOUT_MS)
        thread = null
        runCatching { trk.release() }
        track = null
    }

    private fun loop(trk: AudioTrack) {
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
        val out = ShortArray(format.frameSamples)
        val tone = Ringback(format.sampleRate)
        try {
            while (running) {
                out.fill(0)
                tone.mix(out)
                val w = trk.write(out, 0, out.size)
                if (w < 0) {
                    if (running) {
                        Log.w(TAG, "Ringback write failed ($w)")
                        died = true
                        onDied(this)
                    }
                    return
                }
            }
        } catch (e: Exception) {
            if (running) {
                Log.w(TAG, "Ringback stopped: ${e.message}")
                died = true
                onDied(this)
            }
        }
    }

    companion object {
        private const val TAG = "AgentAudio"
        private const val JOIN_TIMEOUT_MS = 500L
    }
}
