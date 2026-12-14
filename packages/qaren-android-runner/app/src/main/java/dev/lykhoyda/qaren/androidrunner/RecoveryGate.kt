package dev.lykhoyda.qaren.androidrunner

import java.util.EnumMap

// One monitor covers admission, completion and seal comparison. Never hold it across a device call.
class RecoveryGate(instance: String?, private val pid: Int, private val birth: Long) {
    class Sealed : IllegalStateException("RUNNER_FIXTURE_SEALED")
    data class Snapshot(val active: Int, val sealed: Boolean)

    private val generation = instance?.takeIf { it.matches(Regex("[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")) }
    private val counts = EnumMap<Primitive, Receipt.Counts>(Primitive::class.java)
    private var active = 0
    private var sealed = false
    private var appExit = false
    private var started = 0L
    private var replied = 0L
    private var rejected = 0L
    private var declines = 0L
    private var last: Receipt? = null

    val snapshot: Snapshot get() = synchronized(this) { Snapshot(active, sealed) }

    fun <T> counted(kind: Primitive, action: () -> T): T {
        val count = synchronized(this) {
            if (sealed) {
                declines++
                throw Sealed()
            }
            active++
            last = null
            counts.getOrPut(kind) { Receipt.Counts() }.also { it.intent++ }
        }
        var succeeded = false
        try {
            val result = action()
            succeeded = result != false
            return result
        } finally {
            synchronized(this) {
                if (succeeded) count.ok++ else count.fail++
                active--
                last = null
            }
        }
    }

    @Synchronized fun receive(authorized: Boolean = true) {
        started++
        appExit = false
        // The rejection already disqualifies a seal while the error body is still being built.
        if (!authorized) rejected++
    }

    @Synchronized fun rejectedReply(): String {
        replied++
        return "1;rejected;p=0"
    }

    @Synchronized fun reply(received: Long, now: Long): Receipt {
        replied++
        val receipt = Receipt(generation, pid, birth, started, replied, declines, rejected, received, now, counts)
        last = receipt
        return receipt
    }

    @Synchronized fun receipt(): Receipt? = last

    @Synchronized fun seal(expected: Receipt, declareAppExit: Boolean = false): Boolean {
        if (sealed || active != 0 || last != expected || started != replied || declines != 0L ||
            rejected != 0L || generation == null || pid <= 0 || birth <= 0L
        ) return false
        sealed = true
        appExit = declareAppExit
        return true
    }

    @Synchronized fun allowDeclaredAppExit(): Boolean {
        if (!sealed || !appExit || declines != 0L || rejected != 0L || started != replied) return false
        appExit = false
        return true
    }

    @Synchronized fun unseal() {
        sealed = false
        appExit = false
        last = null
    }
}
