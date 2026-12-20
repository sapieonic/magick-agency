package com.magickagency.agent.ring

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class RingLaunchTest {
    private class ListStore : RingTicketStore {
        var records: List<RingTicketRecord> = emptyList()
        var saves = 0

        override fun load() = records

        override fun save(records: List<RingTicketRecord>) {
            this.records = records
            saves++
        }
    }

    private var n = 0
    private val store = ListStore()
    private val tickets = RingLaunchTickets(store) { "nonce-${++n}" }
    private val t0 = 1_800_000_000_000L

    private fun answer(callId: String?, ticket: String?, action: String = RingLaunchExtras.ACTION_ANSWER) =
        RingLaunchRequest(action = action, ring = true, stopRinging = false, callId = callId, ticket = ticket)

    private fun show(callId: String?, ticket: String?) = answer(callId, ticket, RingLaunchExtras.ACTION_SHOW)

    private fun stop(ticket: String?) =
        RingLaunchRequest(action = RingLaunchExtras.ACTION_STOP_RINGING, ring = false, stopRinging = true, callId = null, ticket = ticket)

    // ─── The gate ────────────────────────────────────────────────────────────

    @Test
    fun forgedRingExtrasWithoutATicketOnlyOpenTheApp() {
        tickets.issue(RingLaunchKind.ANSWER, "call-1", t0)
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(answer("call-1", null), tickets, t0))
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(answer("call-1", ""), tickets, t0))
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(answer("call-1", "guessed"), tickets, t0))
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(show("call-1", null), tickets, t0))
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(stop(null), tickets, t0))
        // The ticket the ring issued is still there for the real tap.
        assertEquals(1, store.records.size)
    }

    @Test
    fun theRingsOwnTicketAnswersOnce() {
        val ticket = tickets.issue(RingLaunchKind.ANSWER, "call-1", t0)
        assertEquals(RingLaunch.Answer("call-1"), RingLaunchGate.admit(answer("call-1", ticket), tickets, t0 + 1_000))
        // Used: the same launch again (a replay, a redelivered intent) only opens the app.
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(answer("call-1", ticket), tickets, t0 + 2_000))
        assertTrue(store.records.isEmpty())
    }

    @Test
    fun aTicketIsForItsOwnCall() {
        val ticket = tickets.issue(RingLaunchKind.ANSWER, "call-1", t0)
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(answer("call-2", ticket), tickets, t0))
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(answer(null, ticket), tickets, t0))
        assertEquals(RingLaunch.Answer("call-1"), RingLaunchGate.admit(answer("call-1", ticket), tickets, t0))
    }

    @Test
    fun aTicketIsForItsOwnAction() {
        val showTicket = tickets.issue(RingLaunchKind.SHOW, "call-1", t0)
        // A SHOW ticket does not answer, and a STOP ticket does neither.
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(answer("call-1", showTicket), tickets, t0))
        val stopTicket = tickets.issue(RingLaunchKind.STOP_RINGING, null, t0)
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(answer("call-1", stopTicket), tickets, t0))
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(show("call-1", stopTicket), tickets, t0))
        val answerTicket = tickets.issue(RingLaunchKind.ANSWER, "call-1", t0)
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(stop(answerTicket), tickets, t0))
        // An unknown action with a good ticket opens the app.
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(answer("call-1", answerTicket, "android.intent.action.MAIN"), tickets, t0))
        // Each still works for what it was issued for.
        assertEquals(RingLaunch.Show("call-1"), RingLaunchGate.admit(show("call-1", showTicket), tickets, t0))
        assertEquals(RingLaunch.StopRinging, RingLaunchGate.admit(stop(stopTicket), tickets, t0))
        assertEquals(RingLaunch.Answer("call-1"), RingLaunchGate.admit(answer("call-1", answerTicket), tickets, t0))
    }

    @Test
    fun stopRingingNeedsItsAction() {
        val ticket = tickets.issue(RingLaunchKind.STOP_RINGING, null, t0)
        val wrongAction = RingLaunchRequest(action = RingLaunchExtras.ACTION_SHOW, ring = false, stopRinging = true, callId = null, ticket = ticket)
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(wrongAction, tickets, t0))
        assertEquals(RingLaunch.StopRinging, RingLaunchGate.admit(stop(ticket), tickets, t0))
    }

    @Test
    fun aRingTicketLapses() {
        val ticket = tickets.issue(RingLaunchKind.ANSWER, "call-1", t0)
        val late = t0 + RingLaunchTickets.RING_TICKET_TTL_MS
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(answer("call-1", ticket), tickets, late))
        // The lapsed ticket is dropped on the way.
        assertTrue(store.records.isEmpty())
        val fresh = tickets.issue(RingLaunchKind.SHOW, "call-1", t0)
        assertEquals(RingLaunch.Show("call-1"), RingLaunchGate.admit(show("call-1", fresh), tickets, late - 1))
    }

    @Test
    fun aStopTicketLastsTheAbsenceButNotForever() {
        val ticket = tickets.issue(RingLaunchKind.STOP_RINGING, null, t0)
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(stop(ticket), tickets, t0 + RingLaunchTickets.STOP_TICKET_TTL_MS))
        val again = tickets.issue(RingLaunchKind.STOP_RINGING, null, t0)
        assertEquals(RingLaunch.StopRinging, RingLaunchGate.admit(stop(again), tickets, t0 + 8 * 60 * 60 * 1000L))
    }

    @Test
    fun aClockSetFarBackVoidsATicket() {
        val ticket = tickets.issue(RingLaunchKind.STOP_RINGING, null, t0)
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(stop(ticket), tickets, t0 - RingLaunchTickets.CLOCK_BACK_TOLERANCE_MS - 1))
        val near = tickets.issue(RingLaunchKind.STOP_RINGING, null, t0)
        assertEquals(RingLaunch.StopRinging, RingLaunchGate.admit(stop(near), tickets, t0 - 1_000))
    }

    // ─── Issuing and revoking ─────────────────────────────────────────────────

    @Test
    fun aNewStopTicketReplacesTheOldOne() {
        val first = tickets.issue(RingLaunchKind.STOP_RINGING, null, t0)
        val second = tickets.issue(RingLaunchKind.STOP_RINGING, null, t0 + 1)
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(stop(first), tickets, t0 + 2))
        assertEquals(RingLaunch.StopRinging, RingLaunchGate.admit(stop(second), tickets, t0 + 2))
    }

    @Test
    fun ringTicketsDoNotReplaceEachOther() {
        // The lock-screen ring starts MainActivity with one SHOW ticket while the answered
        // notification is posted with another: both must work.
        val direct = tickets.issue(RingLaunchKind.SHOW, "call-1", t0)
        val notification = tickets.issue(RingLaunchKind.SHOW, "call-1", t0 + 1)
        assertEquals(RingLaunch.Show("call-1"), RingLaunchGate.admit(show("call-1", direct), tickets, t0 + 2))
        assertEquals(RingLaunch.Show("call-1"), RingLaunchGate.admit(show("call-1", notification), tickets, t0 + 3))
    }

    @Test
    fun revokeDropsOnlyThatKind() {
        val stopTicket = tickets.issue(RingLaunchKind.STOP_RINGING, null, t0)
        val answerTicket = tickets.issue(RingLaunchKind.ANSWER, "call-1", t0)
        tickets.revoke(RingLaunchKind.STOP_RINGING)
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(stop(stopTicket), tickets, t0))
        assertEquals(RingLaunch.Answer("call-1"), RingLaunchGate.admit(answer("call-1", answerTicket), tickets, t0))
    }

    @Test
    fun atMostSixteenAreKeptTheOldestGoingFirst() {
        val first = tickets.issue(RingLaunchKind.SHOW, "call-0", t0)
        val rest = (1..RingLaunchTickets.MAX_TICKETS).map { tickets.issue(RingLaunchKind.SHOW, "call-$it", t0 + it) }
        assertEquals(RingLaunchTickets.MAX_TICKETS, store.records.size)
        assertEquals(RingLaunch.Open, RingLaunchGate.admit(show("call-0", first), tickets, t0 + 100))
        assertEquals(RingLaunch.Show("call-1"), RingLaunchGate.admit(show("call-1", rest.first()), tickets, t0 + 100))
    }

    @Test
    fun aMissingTicketWritesNothing() {
        tickets.issue(RingLaunchKind.ANSWER, "call-1", t0)
        val saves = store.saves
        RingLaunchGate.admit(answer("call-1", null), tickets, t0)
        RingLaunchGate.admit(answer("call-1", " "), tickets, t0)
        assertEquals(saves, store.saves)
    }

    // ─── What is kept ─────────────────────────────────────────────────────────

    @Test
    fun theStoreKeepsDigestsNeverTheNonceOrTheCall() {
        val ticket = tickets.issue(RingLaunchKind.ANSWER, "call-secret-id", t0)
        val raw = RingLaunchTickets.encode(store.records)
        assertFalse(raw.contains(ticket))
        assertFalse(raw.contains("call-secret-id"))
        // And it reads back as it was written.
        assertEquals(store.records, RingLaunchTickets.decodeRecords(raw))
    }

    @Test
    fun unreadableLinesAreDropped() {
        val good = RingTicketRecord(RingLaunchKind.SHOW, "abc", 1, 2)
        val raw = RingLaunchTickets.encode(listOf(good)) + "\nNOPE,1,2,x\nSHOW,one,2,x\nSHOW,1,2\nSHOW,1,2,\n"
        assertEquals(listOf(good), RingLaunchTickets.decodeRecords(raw))
        assertEquals(emptyList(), RingLaunchTickets.decodeRecords(null))
        assertEquals(emptyList(), RingLaunchTickets.decodeRecords(""))
    }

    @Test
    fun realNoncesAreLongAndDifferent() {
        val a = RingLaunchTickets.secureNonce()
        val b = RingLaunchTickets.secureNonce()
        assertEquals(43, a.length) // 32 bytes, base64url without padding
        assertFalse(a == b)
    }
}
