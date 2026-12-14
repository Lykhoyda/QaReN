package dev.lykhoyda.qaren.androidrunner

import java.io.File

// Field 22, in kernel ticks since boot. The parenthesized process name can itself contain ')'.
fun readerBirthTicks(): Long = try {
    File("/proc/self/stat").readText().substringAfterLast(") ").split(' ').getOrNull(19)?.toLongOrNull() ?: 0L
} catch (_: Exception) {
    0L
}

enum class Primitive { TAP, BACK, DISMISS, GUARD, DECLINE, START, CLEAR, ALERT, FOCUS, TEXT, KEY, DRAG, PRESS, PINCH }

class Receipt(
    generation: String?, pid: Int, birth: Long, started: Long, replied: Long,
    declines: Long, rejected: Long, received: Long, now: Long, counts: Map<Primitive, Counts>,
) {
    class Counts(var intent: Long = 0, var ok: Long = 0, var fail: Long = 0)

    val header = buildString {
        append("1;g=${generation ?: "unknown"};p=$pid;b=$birth;s=$started;r=$replied")
        append(";d=$declines;t=0;x=$rejected;u=$received;v=$now")
        // Base 36 keeps every triple within 1 KiB in aggregate, even at full counter width.
        counts.forEach { (kind, count) ->
            append(';').append(kind.name.lowercase()).append('=')
            append(count.intent.toString(36)).append(',').append(count.ok.toString(36))
                .append(',').append(count.fail.toString(36))
        }
    }
}

class ReaderReply(private val gate: RecoveryGate, authorized: Boolean, private val now: () -> Long) {
    private val received = if (authorized) now() else null

    init {
        gate.receive(authorized)
    }

    // Call after body encoding and journaling so an early return cannot omit its own outcome.
    fun finish(addHeader: (String, String) -> Unit) {
        val value = if (received == null) gate.rejectedReply() else gate.reply(received, now()).header
        addHeader("Qaren-Receipt", value)
    }
}
