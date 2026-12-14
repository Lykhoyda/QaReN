package dev.lykhoyda.qaren.androidrunner

import java.util.UUID
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test

// Recovery must distinguish one completed action from an outstanding or repeated one.
class RecoveryGateTest {
    private fun gate() = RecoveryGate(UUID.randomUUID().toString(), pid = 1, birth = 1L)

    private fun reply(gate: RecoveryGate): Receipt {
        gate.receive()
        return gate.reply(System.nanoTime(), System.nanoTime())
    }

    @Test
    fun activeAndLateActionsCannotSealAgainstAnEarlierReceipt() {
        val gate = gate()
        val previous = reply(gate)
        assertTrue(gate.counted(Primitive.TAP) {
            assertEquals(1, gate.snapshot.active)
            assertFalse(gate.seal(previous))
            true
        })
        assertFalse(gate.seal(previous))
        assertFalse(gate.counted(Primitive.BACK) { false })
        assertThrows(IllegalArgumentException::class.java) {
            gate.counted(Primitive.TAP) { throw IllegalArgumentException() }
        }
        val latest = reply(gate)
        assertTrue(latest.header.contains(";tap=2,1,1"))
        assertTrue(latest.header.contains(";back=1,0,1"))
        assertTrue(gate.seal(latest))
        assertThrows(RecoveryGate.Sealed::class.java) { gate.counted(Primitive.TAP) { fail("sealed tap ran") } }
        gate.unseal()
        assertTrue(gate.counted(Primitive.TAP) { true })
    }

    @Test
    fun onlyADeclaredAppExitIsAllowedOncePerSeal() {
        val gate = gate()
        assertFalse(gate.allowDeclaredAppExit())
        val last = reply(gate)
        assertTrue(gate.seal(last))
        assertFalse(gate.allowDeclaredAppExit())
        gate.unseal()
        assertTrue(gate.seal(reply(gate), declareAppExit = true))
        assertTrue(gate.allowDeclaredAppExit())
        assertFalse(gate.allowDeclaredAppExit())
        gate.unseal()
        assertFalse(gate.allowDeclaredAppExit())
    }

    @Test
    fun interveningReplyInvalidatesADeclaredExit() {
        val gate = gate()
        assertTrue(gate.seal(reply(gate), declareAppExit = true))
        reply(gate)
        assertFalse(gate.allowDeclaredAppExit())
    }

    @Test
    fun liveReplyDuringAnActionCannotCertifyItsCompletion() {
        val gate = gate()
        lateinit var overlap: Receipt
        gate.counted(Primitive.TAP) {
            overlap = reply(gate)
            assertTrue(overlap.header.contains(";tap=1,0,0"))
            assertFalse(gate.seal(overlap))
            true
        }
        assertFalse(gate.seal(overlap))
        assertTrue(gate.seal(reply(gate)))
    }

    @Test
    fun eightConcurrentSendersCannotRaceIntoASealedGate() {
        val gate = gate()
        val last = reply(gate)
        val pool = Executors.newFixedThreadPool(8)
        val barrier = CyclicBarrier(9)
        try {
            val callers = List(8) {
                pool.submit<Boolean> {
                    barrier.await(10, TimeUnit.SECONDS)
                    try {
                        gate.counted(Primitive.TAP) {
                            val state = gate.snapshot
                            assertTrue(state.active > 0)
                            assertFalse(state.sealed)
                            true
                        }
                    } catch (_: RecoveryGate.Sealed) { false }
                }
            }
            barrier.await(10, TimeUnit.SECONDS)
            val sealed = gate.seal(last)
            assertEquals(if (sealed) 0 else 8, callers.count { it.get(10, TimeUnit.SECONDS) })
            assertEquals(0, gate.snapshot.active)
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun allCountersFitEvenAtFullWidth() {
        val max = Long.MAX_VALUE
        val receipt = Receipt(UUID.randomUUID().toString(), Int.MAX_VALUE, max, max, max, max, max, max, max,
            Primitive.entries.associateWith { Receipt.Counts(max, max, max) })
        assertTrue(receipt.header.length <= 1024)
        for (kind in Primitive.entries) assertTrue(receipt.header.contains(";${kind.name.lowercase()}="))
    }

    @Test
    fun rejectedReplyIsConstantButPoisonsThisGeneration() {
        val gate = gate()
        Primitive.entries.forEach { gate.counted(it) { true } }
        gate.receive(authorized = false)
        gate.rejectedReply()
        val next = reply(gate)
        assertTrue(next.header.contains(";x=1;"))
        assertTrue(next.header.length <= 1024 && next.header.all { it.code in 33..126 })
        assertFalse(gate.seal(next))
        assertFalse(gate().seal(next))
    }

    @Test
    fun receiptIncludesBothRequestsButCannotCertifyAnUnfinishedOne() {
        val gate = gate()
        val before = reply(gate)
        gate.receive()
        assertFalse(gate.seal(before))
        val overlap = reply(gate)
        assertTrue(overlap.header.contains(";s=3;r=2;"))
        assertFalse(gate.seal(overlap))
        val complete = gate.reply(System.nanoTime(), System.nanoTime())
        assertTrue(complete.header.contains(";s=3;r=3;"))
        assertTrue(gate.seal(complete))
    }
}
