/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.rndevagent.androidrunner

import java.io.InputStream

/** Native proof against QaReN's install-time Play Protect prompt contract. */
object PlayProtectPrompt {
    const val OWNER = "com.android.vending"
    const val ACTIVITY = "PlayProtectDialogsActivity"
    const val CAPABILITY = "PLAY_PROTECT_DECLINE_V1"
    const val COMMAND = "playProtectDecline"
    const val MAX_NODES = 600
    const val MAX_DEPTH = 64
    private const val MAX_FOCUS_LINE = 512
    private const val FOCUS_POLL_MS = 20L

    val DECLINE_LABELS = listOf("Don't send", "Don’t send", "DON'T SEND", "DON’T SEND")
    val SEND_LABELS = listOf(
        "Send", "SEND", "Send this time", "SEND THIS TIME",
        "Always send unknown apps", "ALWAYS SEND UNKNOWN APPS",
    )

    data class Focus(val token: String, val owner: String, val activity: String) {
        fun matchesPrompt(token: String): Boolean =
            this.token == token && owner == OWNER && activity == ACTIVITY
    }

    private val focusedWindow = Regex("""mCurrentFocus=Window\{([0-9a-f]{1,32}) u\d+ ([^}]*)\}""")
    private val component = Regex("""([A-Za-z][\w.]*)/([\w.$]+)""")

    fun focus(line: String): Focus? {
        val window = focusedWindow.matchEntire(line.trim()) ?: return null
        val name = component.matchEntire(window.groupValues[2].trim()) ?: return null
        return Focus(window.groupValues[1], name.groupValues[1], name.groupValues[2].substringAfterLast('.'))
    }

    /**
     * The first `mCurrentFocus=` line of a window dump, keeping at most one bounded line and never
     * blocking past the deadline: bytes are read only when the stream reports them available.
     */
    fun readFocusLine(
        stream: InputStream,
        deadline: Long,
        now: () -> Long,
        sleep: (Long) -> Unit,
    ): String? {
        val line = StringBuilder()
        var overflow = false
        val buffer = ByteArray(256)
        fun candidate(): String? =
            if (overflow) null else line.toString().trim().takeIf { it.startsWith("mCurrentFocus=") }
        while (now() < deadline) {
            val available = stream.available()
            if (available <= 0) {
                candidate()?.takeIf { focus(it) != null }?.let { return it }
                sleep(minOf(FOCUS_POLL_MS, maxOf(1L, deadline - now())))
                continue
            }
            val count = stream.read(buffer, 0, minOf(available, buffer.size))
            if (count < 0) return candidate()?.takeIf { focus(it) != null }
            for (index in 0 until count) {
                val byte = buffer[index].toInt() and 0xff
                if (byte == '\n'.code) {
                    candidate()?.let { return it }
                    line.setLength(0)
                    overflow = false
                } else if (!overflow) {
                    if (line.length >= MAX_FOCUS_LINE) {
                        if (line.trimStart().startsWith("mCurrentFocus=")) return null
                        overflow = true
                        line.setLength(0)
                    } else line.append(byte.toChar())
                }
            }
        }
        return null
    }

    data class Target(val path: List<Int>, val label: QaHierarchy.Bounds)
    private data class Entry(val node: QaHierarchy.RawNode, val path: List<Int>)
    private data class Control(val entry: Entry, val label: QaHierarchy.RawNode?)

    private fun label(entry: Entry, entries: List<Entry>): QaHierarchy.RawNode? {
        if (!entry.node.text.isNullOrEmpty()) return entry.node
        return entries.singleOrNull {
            it.path.size > entry.path.size &&
                it.path.take(entry.path.size) == entry.path &&
                !it.node.text.isNullOrEmpty()
        }?.node
    }

    /** Input is one complete, focused window. Return a child path, never a coordinate. */
    fun declineTarget(root: QaHierarchy.RawNode?): Target? {
        val pending = ArrayDeque<Entry>()
        pending.addLast(Entry(root ?: return null, emptyList()))
        val entries = mutableListOf<Entry>()
        var seen = 0
        var declineLabels = 0
        while (pending.isNotEmpty()) {
            val entry = pending.removeLast()
            val node = entry.node
            if (++seen > MAX_NODES || entry.path.size > MAX_DEPTH || node.packageName != OWNER) return null
            if (node.text in DECLINE_LABELS && ++declineLabels > 1) return null
            if (node.children.size > MAX_NODES - seen - pending.size) return null
            entries.add(entry)
            node.children.forEachIndexed { index, child ->
                pending.addLast(Entry(child ?: return null, entry.path + index))
            }
        }
        val controls = entries.filter { it.node.enabled && it.node.clickable }
            .map { Control(it, label(it, entries)) }
        val target = controls.singleOrNull { it.label?.text in DECLINE_LABELS } ?: return null
        val independentSubmit = controls.any { submit ->
            val submitPath = submit.entry.path
            submit.entry.node.visibleToUser && submit.label?.visibleToUser == true &&
                submit.label.text in SEND_LABELS && target.entry.path.take(submitPath.size) != submitPath &&
                submitPath.take(target.entry.path.size) != target.entry.path
        }
        if (!independentSubmit) return null
        if (!target.entry.node.visibleToUser || target.label?.visibleToUser != true) return null
        val label = target.label.bounds ?: return null
        if (label.isEmpty || label.left < 0 || label.top < 0) return null
        val x = ((label.left.toLong() + label.right) / 2L).toInt()
        val y = ((label.top.toLong() + label.bottom) / 2L).toInt()
        if (target.entry.node.bounds?.contains(x, y) != true) return null
        if (controls.any {
                val path = it.entry.path
                val container = target.entry.path.take(path.size) == path
                !container && it.entry.node.bounds?.contains(x, y) == true
            }
        ) return null
        return Target(target.entry.path, label)
    }
}
