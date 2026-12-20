package com.magickagency.agent.ring

import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

/**
 * What a ring launch of `MainActivity` asks for (F28, SEC140). `MainActivity` is exported (it is
 * the launcher), so any installed app can start it with any action and extras: a launch is
 * believed only when it carries a ticket the ring issued for that very purpose.
 */
enum class RingLaunchKind {
    /** The ringing notification's Answer: answer the ring, and show over the lock screen. */
    ANSWER,

    /** After Answer (the lock-screen ring, a headset, the answered notification): show over the lock screen. */
    SHOW,

    /** The away notification's "Stop ringing". */
    STOP_RINGING,
}

/** What `MainActivity` does with a launch, once its ticket was checked ([RingLaunchGate.admit]). */
sealed class RingLaunch {
    /** Nothing from the ring (no ring extras, or a ticket that did not check out): the app just opens. */
    object Open : RingLaunch() {
        override fun toString() = "Open"
    }

    data class Answer(val callId: String) : RingLaunch()

    data class Show(val callId: String) : RingLaunch()

    object StopRinging : RingLaunch() {
        override fun toString() = "StopRinging"
    }
}

/**
 * One outstanding ticket as kept: the SHA-256 of its kind, nonce and call id ([digest], base64url),
 * never the nonce or the call id themselves. [issuedAtMs] and [expiresAtMs] are this phone's clock.
 */
data class RingTicketRecord(val kind: RingLaunchKind, val digest: String, val issuedAtMs: Long, val expiresAtMs: Long)

/** Where the outstanding tickets live (app-private preferences on the phone, a list in the tests). */
interface RingTicketStore {
    fun load(): List<RingTicketRecord>

    fun save(records: List<RingTicketRecord>)
}

/**
 * The ring's launch tickets (SEC140, SEC141). Each intent the ring sends to `MainActivity` (from
 * its notifications' PendingIntents, or started directly by the ring's own code) carries a fresh
 * random nonce ([issue]): 32 bytes from [SecureRandom]. The ticket is bound to its [RingLaunchKind]
 * and call id, used once ([redeem] removes it), and short-lived ([ttlMs]). A launch from another
 * app cannot know a nonce: PendingIntents are opaque to other apps, and an intent this app starts
 * is delivered only to this app.
 *
 * Every method is synchronised: notifications are posted on the main thread, but nothing here
 * relies on it.
 */
class RingLaunchTickets(
    private val store: RingTicketStore,
    private val newNonce: () -> String = ::secureNonce,
) {
    /**
     * A new ticket for [kind] (and [callId], for [RingLaunchKind.ANSWER] and [RingLaunchKind.SHOW]).
     * Issuing a [RingLaunchKind.STOP_RINGING] ticket revokes the earlier one: there is one away
     * notification, and its PendingIntent now carries the new nonce. Ring tickets are not revoked
     * by a newer one: the lock-screen ring starts `MainActivity` with one while the answered
     * notification is posted with another.
     */
    @Synchronized
    fun issue(kind: RingLaunchKind, callId: String?, nowMs: Long): String {
        val nonce = newNonce()
        val kept = live(store.load(), nowMs).filter { kind != RingLaunchKind.STOP_RINGING || it.kind != kind }
        val record = RingTicketRecord(kind, digest(kind, nonce, callId), nowMs, nowMs + ttlMs(kind))
        // At most MAX_TICKETS: the oldest go first (they would lapse soon anyway).
        val all = (kept + record).sortedBy { it.issuedAtMs }.takeLast(MAX_TICKETS)
        store.save(all)
        return nonce
    }

    /**
     * Whether [nonce] is a live ticket of [kind] for [callId]; when it is, it is used up. A missing
     * or blank nonce checks nothing and writes nothing.
     */
    @Synchronized
    fun redeem(kind: RingLaunchKind, nonce: String?, callId: String?, nowMs: Long): Boolean {
        if (nonce.isNullOrBlank()) return false
        val records = store.load()
        val live = live(records, nowMs)
        val want = decode(digest(kind, nonce, callId))
        // Every record is compared, in constant time, whatever matched first.
        var match: RingTicketRecord? = null
        for (r in live) {
            val have = decode(r.digest) ?: continue
            if (r.kind == kind && want != null && MessageDigest.isEqual(have, want) && match == null) match = r
        }
        if (match != null) {
            store.save(live - match)
        } else if (live.size != records.size) {
            store.save(live)
        }
        return match != null
    }

    /** Drops every ticket of [kind] (the away notification taken down: its "Stop ringing" is gone). */
    @Synchronized
    fun revoke(kind: RingLaunchKind) {
        val records = store.load()
        val kept = records.filter { it.kind != kind }
        if (kept.size != records.size) store.save(kept)
    }

    companion object {
        /**
         * A ring ticket outlives what it was issued for: a ring rings for at most [RingWire.RING_MS],
         * and the answered notification is up for at most the accept grace after Answer.
         */
        const val RING_TICKET_TTL_MS = RingWire.RING_MS + RingWire.ACCEPT_GRACE_MS + RingWire.GRACE_MARGIN_MS

        /**
         * The away notification is up for the agent's whole absence. A tap later than this only
         * opens the app (Dart says the notification again at every park, which issues a new ticket).
         */
        const val STOP_TICKET_TTL_MS = 24L * 60 * 60 * 1000

        /** A ticket "issued" further ahead than this (the phone's clock set back) is no longer believed. */
        const val CLOCK_BACK_TOLERANCE_MS = 5L * 60 * 1000

        const val MAX_TICKETS = 16

        fun ttlMs(kind: RingLaunchKind): Long = if (kind == RingLaunchKind.STOP_RINGING) STOP_TICKET_TTL_MS else RING_TICKET_TTL_MS

        private val random = SecureRandom()

        fun secureNonce(): String {
            val bytes = ByteArray(32)
            random.nextBytes(bytes)
            return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
        }

        fun digest(kind: RingLaunchKind, nonce: String, callId: String?): String {
            val md = MessageDigest.getInstance("SHA-256")
            md.update(kind.name.toByteArray(Charsets.UTF_8))
            md.update(0)
            md.update(nonce.toByteArray(Charsets.UTF_8))
            md.update(0)
            md.update((callId ?: "").toByteArray(Charsets.UTF_8))
            return Base64.getUrlEncoder().withoutPadding().encodeToString(md.digest())
        }

        private fun decode(digest: String): ByteArray? = try {
            Base64.getUrlDecoder().decode(digest)
        } catch (e: IllegalArgumentException) {
            null
        }

        private fun live(records: List<RingTicketRecord>, nowMs: Long): List<RingTicketRecord> =
            records.filter { nowMs < it.expiresAtMs && nowMs >= it.issuedAtMs - CLOCK_BACK_TOLERANCE_MS }

        /** One line per record: `kind,issuedAt,expiresAt,digest` (base64url has no commas). */
        fun encode(records: List<RingTicketRecord>): String =
            records.joinToString("\n") { "${it.kind.name},${it.issuedAtMs},${it.expiresAtMs},${it.digest}" }

        /** [encode]'s lines back; a line that does not read is dropped. */
        fun decodeRecords(raw: String?): List<RingTicketRecord> {
            if (raw.isNullOrEmpty()) return emptyList()
            return raw.split('\n').mapNotNull { line ->
                val parts = line.split(',')
                if (parts.size != 4) return@mapNotNull null
                val kind = RingLaunchKind.entries.firstOrNull { it.name == parts[0] } ?: return@mapNotNull null
                val issued = parts[1].toLongOrNull() ?: return@mapNotNull null
                val expires = parts[2].toLongOrNull() ?: return@mapNotNull null
                if (parts[3].isEmpty()) return@mapNotNull null
                RingTicketRecord(kind, parts[3], issued, expires)
            }
        }
    }
}

/**
 * The actions and extras of the ring's launches of `MainActivity` ([RingIntents] names them too).
 * Here, Android-free, so [RingLaunchGate] is JVM-tested.
 */
object RingLaunchExtras {
    /** Launched for a ring: `MainActivity` shows over the lock screen and asks to dismiss the keyguard. */
    const val EXTRA_RING = "com.magickagency.agent.ring.EXTRA_RING"
    const val EXTRA_CALL_ID = "com.magickagency.agent.ring.EXTRA_CALL_ID"

    /** The away notification's "Stop ringing" (this absence only). */
    const val EXTRA_STOP_RINGING = "com.magickagency.agent.ring.EXTRA_STOP_RINGING"

    /** The launch's ticket ([RingLaunchTickets]): without a live one, the ring's extras are ignored. */
    const val EXTRA_TICKET = "com.magickagency.agent.ring.EXTRA_TICKET"

    const val ACTION_ANSWER = "com.magickagency.agent.ring.ANSWER"
    const val ACTION_SHOW = "com.magickagency.agent.ring.SHOW"
    const val ACTION_STOP_RINGING = "com.magickagency.agent.ring.STOP_RINGING"

    /** Every extra above: `MainActivity` takes them all off a launch once it has read them. */
    val ALL = listOf(EXTRA_RING, EXTRA_CALL_ID, EXTRA_STOP_RINGING, EXTRA_TICKET)
}

/**
 * What `MainActivity` reads from a launch, before it believes any of it: the action and the ring's
 * extras ([RingLaunchExtras]). Android-free, so the rule is JVM-tested.
 */
data class RingLaunchRequest(
    val action: String?,
    val ring: Boolean,
    val stopRinging: Boolean,
    val callId: String?,
    val ticket: String?,
)

/**
 * The rule `MainActivity` follows (SEC140): a launch drives the ring only with a ticket the ring
 * issued for that action and that call, used once and in time. Anything else opens the app and
 * nothing more. Only the call id comes from the launch, and only to be checked against the
 * ticket: the offer token, the session and the server's address are the ring's own
 * ([RingStateMachine], the build's config), never a launch's.
 */
object RingLaunchGate {
    fun admit(request: RingLaunchRequest, tickets: RingLaunchTickets, nowMs: Long): RingLaunch {
        if (request.stopRinging) {
            if (request.action != RingLaunchExtras.ACTION_STOP_RINGING) return RingLaunch.Open
            return if (tickets.redeem(RingLaunchKind.STOP_RINGING, request.ticket, null, nowMs)) RingLaunch.StopRinging else RingLaunch.Open
        }
        if (!request.ring) return RingLaunch.Open
        val callId = request.callId?.takeIf { it.isNotBlank() } ?: return RingLaunch.Open
        val kind = when (request.action) {
            RingLaunchExtras.ACTION_ANSWER -> RingLaunchKind.ANSWER
            RingLaunchExtras.ACTION_SHOW -> RingLaunchKind.SHOW
            else -> return RingLaunch.Open
        }
        if (!tickets.redeem(kind, request.ticket, callId, nowMs)) return RingLaunch.Open
        return if (kind == RingLaunchKind.ANSWER) RingLaunch.Answer(callId) else RingLaunch.Show(callId)
    }
}
