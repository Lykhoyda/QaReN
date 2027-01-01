/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import java.io.ByteArrayOutputStream
import java.io.FilterInputStream
import java.io.InputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Android gives every TYPE_TOAST window FLAG_NOT_TOUCHABLE, so WindowManager omits toast windows
 * from UiAutomation.getWindows(). This probe reads NotificationManagerService's active toast queue
 * header without touching UiDevice's single accessibility listener.
 */
object ToastProbe {
    const val CAPABILITY = "ANDROID_TOAST_V1"
    const val NOTIFICATION_DUMP = "dumpsys notification"
    const val READ_BUDGET_MS = 1_500L
    private const val MAX_DUMP_BYTES = 64 * 1024

    data class QueuedToast(val pkg: String, val text: String?)

    enum class UnreadableReason(val wire: String) {
        CUSTOM("custom"),
        PROBE_UNAVAILABLE("probe-unavailable"),
        // Its look was answered before the read had ended. A later look's answer brings what it found.
        LATE("late"),
    }

    sealed interface State {
        data object Absent : State
        data class Shown(
            val text: String,
            val queuedTexts: List<String> = emptyList(),
            val queuedUnreadable: Boolean = false,
        ) : State
        data class Pending(
            val text: String,
            val queuedTexts: List<String> = emptyList(),
            val queuedUnreadable: Boolean = false,
        ) : State
        data class Unreadable(val reason: UnreadableReason) : State
    }

    // NotificationManagerService prints "  Toast Queue:" right after line 1 and ends it with "  \n"
    // before "  Notification List:" / "  mMaxPackageEnqueueRate=" / "  mArchive=". Handing back the
    // header there avoids holding the notification archive in memory while the worker drains the rest
    // of the stream to EOF and closes it, so Android 9 and older never see a broken pipe.
    // Every pattern avoids lookbehind so Android's ICU regex engine compiles it identically to the JVM.
    private val queueClosedBeforeNextSection =
        Regex("""duration=-?\d+\}?\r?\n  \r?\n  \S[^\n]*\n""")

    private val eofQueueClosing =
        Regex("""duration=-?\d+\}?\r?\n  \r?(?:\n|$)""")

    private val parsedQueueClosing =
        Regex("""(duration=-?\d+\}?)\n  (?:\n|$)""")

    private val recordStart =
        Regex("""(?m)^    (?:TextToastRecord|CustomToastRecord|ToastRecord)\{[0-9a-fA-F]+ """)

    private val textRecordHeader =
        Regex("""^    TextToastRecord\{[0-9a-fA-F]+ \d+:([^\s/]+)/\S+""")

    private val textRecordBody =
        Regex(
            """^    TextToastRecord\{[0-9a-fA-F]+ \d+:([^\s/]+)/\S+(?: isSystemToast=(?:true|false))? token=\S+ text=([\s\S]*) duration=-?\d+\}$""",
        )

    private val customRecordHeader =
        Regex("""^    CustomToastRecord\{[0-9a-fA-F]+ \d+:([^\s/]+)/\S+\b""")

    private val legacyRecordHeader =
        Regex("""^    ToastRecord\{[0-9a-fA-F]+ (?:pkg=([^\s\}]+)|\d+:([^\s/]+)/\S+)\b""")

    /**
     * Owns [stream]: returns the toast header as soon as it is complete (or null on timeout/overflow),
     * while a background daemon thread drains any remaining bytes to EOF before closing [stream].
     * Never close [stream] or its underlying descriptor from the caller: on Android 6 to 9, an early
     * close causes EPIPE in UiAutomationConnection's writer thread and terminates the instrumentation.
     */
    fun readNotificationHeader(
        stream: InputStream,
        timeoutMs: Long = READ_BUDGET_MS,
    ): String? {
        val result = AtomicReference<String?>(null)
        val latch = CountDownLatch(1)
        var started = false
        try {
            Thread({
                val drainBuffer = ByteArray(4096)
                try {
                    result.set(readNotificationHeaderBlocking(stream))
                } catch (_: Exception) {
                    result.set(null)
                } finally {
                    latch.countDown()
                    try {
                        while (stream.read(drainBuffer) >= 0) {
                            // Discard remaining notification dump output until EOF.
                        }
                    } catch (_: Exception) {
                    } finally {
                        runCatching { stream.close() }
                    }
                }
            }, "qaren-toast-probe").apply {
                isDaemon = true
                start()
                started = true
            }
        } finally {
            if (!started) runCatching { stream.close() }
        }
        if (!latch.await(timeoutMs, TimeUnit.MILLISECONDS)) {
            return null
        }
        return result.get()
    }

    private fun readNotificationHeaderBlocking(stream: InputStream): String? {
        val out = ByteArrayOutputStream(512)
        val buffer = ByteArray(512)
        fun finished(eof: Boolean): String? {
            val text = out.toString(Charsets.UTF_8.name())
            if (!text.startsWith("Current Notification Manager state")) return null
            val firstNewline = text.indexOf('\n')
            if (firstNewline < 0) return text.takeIf { eof }
            val afterFirst = firstNewline + 1
            val secondNewline = text.indexOf('\n', afterFirst)
            if (secondNewline < 0) {
                return text.takeIf { eof && text.substring(afterFirst).trimEnd('\r') != "  Toast Queue:" }
            }
            val secondLine = text.substring(afterFirst, secondNewline).trimEnd('\r')
            if (secondLine != "  Toast Queue:") return text
            val rest = text.substring(secondNewline)
            if (queueClosedBeforeNextSection.containsMatchIn(rest)) return text
            return text.takeIf { eof && eofQueueClosing.containsMatchIn(rest) }
        }
        while (true) {
            val toRead = minOf(buffer.size, MAX_DUMP_BYTES - out.size() + 1)
            val count = stream.read(buffer, 0, toRead)
            if (count < 0) return finished(eof = true)
            if (count == 0) continue
            out.write(buffer, 0, count)
            if (out.size() > MAX_DUMP_BYTES) return null
            finished(eof = false)?.let { return it }
        }
    }

    private fun leftMs(since: Long) = READ_BUDGET_MS - (System.nanoTime() - since) / 1_000_000L

    /** [stale]: the queue came so long after its look began that a listed toast of that look can be gone from it. */
    data class Waited(val toast: State, val stale: Boolean)

    /** The toast that an absence check waits for and judges by, however late it is for a look with a private list. */
    fun waited(appPackage: String, listedSince: Long?, dump: () -> InputStream): Waited {
        val queue = try {
            readNotificationHeader(dump())?.let(::parseToastQueue)
        } catch (_: Exception) {
            null
        }
        return Waited(evaluate(appPackage, queue), listedSince != null && leftMs(listedSince) <= 0)
    }

    // Guarded by [besideLock], which nobody holds while a dump is opened, read or closed.
    private class Look(val id: String) {
        var found: State? = null
    }

    private val besideLock = Any()
    // The reads whose dump has not ended. One that hangs keeps its place, so that no others pile up behind it.
    private var besideOut = 0
    private val late = ArrayList<Look>()
    private const val MAX_BESIDE = 4

    /**
     * Reads the toast for the look with this [id] on a thread of its own, so that nobody waits for it. Ask the result
     * once, when that look is answered. No toast is read while [MAX_BESIDE] older reads are still out.
     */
    fun beside(id: String, appPackage: String, dump: () -> InputStream): () -> State {
        // From here and not from the opened dump: a toast of this look can be gone from a queue that opens late.
        val started = System.nanoTime()
        fun leftMs() = leftMs(started)
        val look = Look(id)
        val hasPlace = synchronized(besideLock) { (besideOut < MAX_BESIDE).also { if (it) besideOut += 1 } }
        if (!hasPlace) return { evaluate(appPackage, null) }
        fun freePlace() = synchronized(besideLock) { besideOut -= 1 }
        Thread({
            val opened = try {
                dump()
            } catch (_: Exception) {
                freePlace()
                null
            }
            val stream = opened?.let {
                object : FilterInputStream(it) {
                    override fun close() {
                        freePlace()
                        super.close()
                    }
                }
            }
            val queue = try {
                stream?.let { readNotificationHeader(it, leftMs()) }?.takeIf { leftMs() > 0 }?.let(::parseToastQueue)
            } catch (_: Exception) {
                null
            }
            val found = evaluate(appPackage, queue)
            synchronized(besideLock) { look.found = found }
        }, "qaren-toast-beside").apply {
            isDaemon = true
            start()
        }
        return {
            synchronized(besideLock) {
                look.found ?: State.Unreadable(UnreadableReason.LATE).also { late.add(look) }
            }
        }
    }

    /** What the reads that were late for their own look have found since, by that look's id. Each is told once. */
    fun foundLate(): Map<String, State> = synchronized(besideLock) {
        val (ended, reading) = late.partition { it.found != null }
        late.clear()
        late.addAll(reading)
        ended.associate { it.id to it.found!! }
    }

    fun parseToastQueue(dump: String): List<QueuedToast>? {
        val normalized = dump.replace("\r\n", "\n")
        if (!normalized.startsWith("Current Notification Manager state")) return null
        val firstNewline = normalized.indexOf('\n')
        if (firstNewline < 0) return emptyList()
        val afterFirst = firstNewline + 1
        val secondNewline = normalized.indexOf('\n', afterFirst)
        val secondLine =
            if (secondNewline < 0) normalized.substring(afterFirst)
            else normalized.substring(afterFirst, secondNewline)
        if (secondLine != "  Toast Queue:") return emptyList()
        if (secondNewline < 0) return null

        val afterHeader = normalized.substring(secondNewline + 1)
        val closing = parsedQueueClosing.find(afterHeader) ?: return null
        val durationEnd = closing.groups[1]?.range?.last ?: return null
        val body = afterHeader.substring(0, durationEnd + 1)
        if (body.isBlank()) return null

        val starts = recordStart.findAll(body).map { it.range.first }.toList()
        if (starts.isEmpty() || starts.first() != 0) return null

        val records = ArrayList<QueuedToast>(starts.size)
        for (i in starts.indices) {
            val end = if (i + 1 < starts.size) starts[i + 1] - 1 else body.length
            val chunk = body.substring(starts[i], end)
            when {
                chunk.startsWith("    TextToastRecord{") -> {
                    val full = textRecordBody.matchEntire(chunk)
                    if (full != null) {
                        records.add(QueuedToast(full.groupValues[1], full.groupValues[2]))
                    } else {
                        val header = textRecordHeader.find(chunk) ?: return null
                        records.add(QueuedToast(header.groupValues[1], null))
                    }
                }
                chunk.startsWith("    CustomToastRecord{") -> {
                    val header = customRecordHeader.find(chunk) ?: return null
                    records.add(QueuedToast(header.groupValues[1], null))
                }
                chunk.startsWith("    ToastRecord{") -> {
                    val header = legacyRecordHeader.find(chunk) ?: return null
                    val pkg = header.groupValues[1].ifEmpty { header.groupValues[2] }
                    if (pkg.isEmpty()) return null
                    records.add(QueuedToast(pkg, null))
                }
                else -> return null
            }
        }
        return records
    }

    fun evaluate(
        appPackage: String,
        queue: List<QueuedToast>?,
    ): State {
        if (queue == null) return State.Unreadable(UnreadableReason.PROBE_UNAVAILABLE)
        val front = queue.firstOrNull() ?: return State.Absent
        val ownQueued = queue.drop(1).filter { it.pkg == appPackage }
        val queuedTexts = ownQueued.mapNotNull { it.text }
        val queuedUnreadable = ownQueued.any { it.text == null }

        if (front.pkg == appPackage) {
            val text = front.text ?: return State.Unreadable(UnreadableReason.CUSTOM)
            return State.Shown(text, queuedTexts, queuedUnreadable)
        }

        if (queuedUnreadable) return State.Unreadable(UnreadableReason.CUSTOM)
        if (queuedTexts.isNotEmpty()) {
            return State.Pending(queuedTexts.first(), queuedTexts.drop(1))
        }
        return State.Absent
    }
}
