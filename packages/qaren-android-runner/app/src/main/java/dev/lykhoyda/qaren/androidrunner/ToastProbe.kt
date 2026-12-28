/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import java.io.ByteArrayOutputStream
import java.io.InputStream

/**
 * Android gives every TYPE_TOAST window FLAG_NOT_TOUCHABLE, so WindowManager omits toast windows
 * from UiAutomation.getWindows(). This probe reads NotificationManagerService's active toast queue
 * and WindowManager's TYPE_TOAST window tokens without touching UiDevice's accessibility listener.
 */
object ToastProbe {
    const val CAPABILITY = "ANDROID_TOAST_V1"
    const val NOTIFICATION_DUMP = "dumpsys notification"
    const val WINDOW_TOKENS_DUMP = "dumpsys window tokens"
    const val READ_BUDGET_MS = 1_500L
    private const val TYPE_TOAST = 2005
    private const val MAX_DUMP_BYTES = 64 * 1024
    private const val STREAM_POLL_MS = 10L

    data class QueuedToast(val pkg: String, val text: String?)

    enum class UnreadableReason(val wire: String) {
        CUSTOM("custom"),
        FADING("fading"),
        PROBE_UNAVAILABLE("probe-unavailable"),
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
    // before "  Notification List:" / "  mMaxPackageEnqueueRate=" / "  mArchive=". Stopping there
    // avoids reading the notification archive while keeping multi-line UTF-8 toast text intact.
    private val queueClosedBeforeNextSection =
        Regex("""duration=-?\d+\}?\r?\n  \r?\n  \S[^\n]*\n""")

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
        Regex("""^    ToastRecord\{[0-9a-fA-F]+ (?:pkg=([^\s}]+)|\d+:([^\s/]+)/\S+)\b""")

    private val windowTypeValue = Regex("""^windowType=(\d+)\b""")

    fun readNotificationHeader(
        stream: InputStream,
        deadline: Long,
        now: () -> Long,
        sleep: (Long) -> Unit,
    ): String? {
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
            return text.takeIf { eof && Regex("""duration=-?\d+\}?\r?\n  \r?(?:\n|$)""").containsMatchIn(rest) }
        }
        while (now() < deadline) {
            val available = stream.available()
            if (available <= 0) {
                finished(eof = false)?.let { return it }
                sleep(minOf(STREAM_POLL_MS, maxOf(1L, deadline - now())))
                continue
            }
            val toRead = minOf(available, buffer.size, MAX_DUMP_BYTES - out.size() + 1)
            val count = stream.read(buffer, 0, toRead)
            if (count < 0) return finished(eof = true)
            out.write(buffer, 0, count)
            if (out.size() > MAX_DUMP_BYTES) return null
            finished(eof = false)?.let { return it }
        }
        return null
    }

    fun readWindowTokens(
        stream: InputStream,
        deadline: Long,
        now: () -> Long,
        sleep: (Long) -> Unit,
    ): String? {
        val out = ByteArrayOutputStream(2048)
        val buffer = ByteArray(1024)
        while (now() < deadline) {
            val available = stream.available()
            if (available <= 0) {
                sleep(minOf(STREAM_POLL_MS, maxOf(1L, deadline - now())))
                continue
            }
            val toRead = minOf(available, buffer.size, MAX_DUMP_BYTES - out.size() + 1)
            val count = stream.read(buffer, 0, toRead)
            if (count < 0) {
                val text = out.toString(Charsets.UTF_8.name())
                return text.takeIf { it.lineSequence().firstOrNull()?.startsWith("WINDOW MANAGER TOKENS") == true }
            }
            out.write(buffer, 0, count)
            if (out.size() > MAX_DUMP_BYTES) return null
        }
        return null
    }

    fun parseToastQueue(dump: String): List<QueuedToast>? {
        val normalized = dump.replace("\r\n", "\n")
        if (!normalized.startsWith("Current Notification Manager state")) return null
        val firstNewline = normalized.indexOf('\n')
        if (firstNewline < 0) return emptyList()
        val afterFirst = firstNewline + 1
        val secondNewline = normalized.indexOf('\n', afterFirst)
        val secondLine = if (secondNewline < 0) normalized.substring(afterFirst) else normalized.substring(afterFirst, secondNewline)
        if (secondLine != "  Toast Queue:") return emptyList()
        if (secondNewline < 0) return null

        val afterHeader = normalized.substring(secondNewline + 1)
        val closing = Regex("""(?<=duration=-?\d+\}?)\n  (?:\n|$)""").find(afterHeader) ?: return null
        val body = afterHeader.substring(0, closing.range.first)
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

    fun hasShownToastWindow(windowTokensDump: String): Boolean? {
        val normalized = windowTokensDump.replace("\r\n", "\n")
        val lines = normalized.lines()
        if (lines.firstOrNull()?.startsWith("WINDOW MANAGER TOKENS") != true) return null

        var inToken = false
        var hasChildren: Boolean? = null
        var tokenType: Int? = null
        fun checkBlock(): Boolean? {
            if (!inToken || tokenType != TYPE_TOAST) return false
            return hasChildren
        }

        for (line in lines.drop(1)) {
            if (line.startsWith("  WindowToken{")) {
                when (checkBlock()) {
                    null -> return null
                    true -> return true
                    false -> Unit
                }
                inToken = true
                hasChildren = null
                tokenType = null
            } else if (inToken && line.startsWith("    ")) {
                val trimmed = line.trim()
                if (trimmed.startsWith("windows=")) {
                    hasChildren = trimmed != "windows=[]"
                } else {
                    windowTypeValue.find(trimmed)?.let {
                        tokenType = it.groupValues[1].toIntOrNull()
                    }
                }
            } else if (line.startsWith("  ") && !line.startsWith("    ")) {
                when (checkBlock()) {
                    null -> return null
                    true -> return true
                    false -> Unit
                }
                inToken = false
            }
        }
        return checkBlock()
    }

    fun evaluate(
        appPackage: String,
        queue: List<QueuedToast>?,
        recentOwnToast: Boolean,
        checkFadingWindow: Boolean,
        windowShown: () -> Boolean?,
    ): State {
        if (queue == null) return State.Unreadable(UnreadableReason.PROBE_UNAVAILABLE)
        val ownQueued = queue.drop(1).filter { it.pkg == appPackage }
        val queuedTexts = ownQueued.mapNotNull { it.text }
        val queuedUnreadable = ownQueued.any { it.text == null }
        val front = queue.firstOrNull()

        if (front != null && front.pkg == appPackage) {
            val text = front.text ?: return State.Unreadable(UnreadableReason.CUSTOM)
            return when (windowShown()) {
                null -> State.Unreadable(UnreadableReason.PROBE_UNAVAILABLE)
                true -> State.Shown(text, queuedTexts, queuedUnreadable)
                false -> State.Pending(text, queuedTexts, queuedUnreadable)
            }
        }

        if (front != null) {
            if (queuedUnreadable) return State.Unreadable(UnreadableReason.CUSTOM)
            if (queuedTexts.isNotEmpty()) {
                return State.Pending(queuedTexts.first(), queuedTexts.drop(1), queuedUnreadable = false)
            }
            if (!recentOwnToast) return State.Absent
            return when (windowShown()) {
                null -> State.Unreadable(UnreadableReason.PROBE_UNAVAILABLE)
                true -> State.Unreadable(UnreadableReason.FADING)
                false -> State.Absent
            }
        }

        if (!checkFadingWindow && !recentOwnToast) return State.Absent
        return when (windowShown()) {
            null -> State.Unreadable(UnreadableReason.PROBE_UNAVAILABLE)
            true -> State.Unreadable(UnreadableReason.FADING)
            false -> State.Absent
        }
    }
}
