package dev.lykhoyda.qaren.androidrunner

import java.util.UUID
import org.junit.Assert.*
import org.junit.Test

// A status probe must remain distinguishable from its earlier command without modifying that result.
class ReaderReplyTest {
    private val id = UUID.randomUUID().toString()
    private val gate = RecoveryGate(id, pid = 456, birth = 987654L)

    private fun finish(reply: ReaderReply): String {
        val headers = mutableListOf<Pair<String, String>>()
        reply.finish { name, value -> headers.add(name to value) }
        val (name, value) = headers.single()
        assertEquals("Qaren-Receipt", name)
        return value
    }

    @Test
    fun rejectionWithholdsIdentityAndTheNextLiveHeaderIncludesTheFinalAction() {
        assertEquals("1;rejected;p=0", finish(ReaderReply(gate, false, System::nanoTime)))
        val command = ReaderReply(gate, true, System::nanoTime)
        gate.counted(Primitive.CLEAR) { true }
        val header = finish(command)
        assertTrue(header.startsWith("1;g=$id;p=456;b=987654;s=2;r=2;d=0;t=0;x=1;"))
        assertTrue(header.endsWith(";clear=1,1,0"))
        assertTrue(finish(ReaderReply(gate, true, System::nanoTime)).contains(";s=3;r=3;"))
    }

    @Test
    fun rejectionPreventsSealingBeforeTheErrorBodyIsReady() {
        gate.receive()
        val last = gate.reply(System.nanoTime(), System.nanoTime())
        val denied = ReaderReply(gate, false, System::nanoTime)
        assertFalse(gate.seal(last))
        val overlap = finish(ReaderReply(gate, true, System::nanoTime))
        assertTrue(overlap.contains(";s=3;r=2;d=0;t=0;x=1;"))
        assertEquals("1;rejected;p=0", finish(denied))
    }

    @Test
    fun probeSupersedesTheCommandAsTheLastLiveReceipt() {
        assertNull(gate.receipt())
        val command = ReaderReply(gate, true, System::nanoTime)
        gate.counted(Primitive.TAP) { true }
        finish(command)
        val earlier = requireNotNull(gate.receipt())
        val header = finish(ReaderReply(gate, true, System::nanoTime))
        val live = requireNotNull(gate.receipt())
        assertEquals(header, live.header)
        assertTrue(header.contains(";s=2;r=2;"))
        assertTrue(header.endsWith(";tap=1,1,0"))
        assertFalse(gate.seal(earlier))
        assertTrue(gate.seal(live))
        gate.unseal()
        assertNull(gate.receipt())
    }

    @Test
    fun onlyAStoredResultCarriesProvenanceAtStatusTime() {
        val journal = CommandJournal()
        val command = "c-${UUID.randomUUID()}"
        val body = """{"ok":true,"data":{"tapped":true}}"""
        assertEquals(mapOf("commandId" to command, "state" to "unknown"), journal.statusData(command) { it })
        journal.record(command, "tap", true, body)
        val data = journal.statusData(command) { it }
        assertEquals(true, data["fromJournal"])
        assertEquals(body, data["result"])
        journal.record(command, "snapshot", true, body)
        assertEquals(mapOf("commandId" to command, "state" to "completed"), journal.statusData(command) { it })
    }
}
