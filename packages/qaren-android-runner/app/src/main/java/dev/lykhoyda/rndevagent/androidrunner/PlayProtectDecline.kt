/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.rndevagent.androidrunner

/** Decisions for one decline command, independent of UiAutomation. */
internal class PlayProtectDecline(private val now: () -> Long) {
    enum class Result(val code: String?) {
        CLOSED(null),
        UNPROVEN("PLAY_PROTECT_UNPROVEN"),
        MOVED("PLAY_PROTECT_MOVED"),
        NOT_CLOSED("PLAY_PROTECT_NOT_CLOSED"),
        PRESS_REFUSED("PLAY_PROTECT_PRESS_REFUSED"),
        REPEATED("PLAY_PROTECT_REPEATED"),
    }

    /** Both callbacks capture the same node handle from the verified traversal. */
    data class BoundDecline(val refresh: () -> Boolean, val click: () -> Boolean)

    private val attempted = mutableSetOf<String>()

    /**
     * The adapter retains the verified node through refresh and action. The click
     * callback performs the action directly on that node.
     */
    fun run(
        token: String,
        deadline: Long,
        alive: () -> Boolean,
        prove: () -> BoundDecline?,
        focus: (Long) -> PlayProtectPrompt.Focus?,
        sleep: (Long) -> Unit,
    ): Result {
        fun current(): Boolean = alive() && now() < deadline
        if (!current()) return Result.UNPROVEN
        if (synchronized(attempted) { token in attempted || attempted.size >= MAX_CLICKS }) return Result.REPEATED
        val initial = focus(deadline) ?: return Result.UNPROVEN
        if (!initial.matchesPrompt(token)) return Result.MOVED
        val bound = prove() ?: return Result.UNPROVEN
        if (!current()) return Result.UNPROVEN
        val beforeClick = focus(deadline) ?: return Result.UNPROVEN
        if (!current()) return Result.UNPROVEN
        if (!beforeClick.matchesPrompt(token)) return Result.MOVED
        if (!bound.refresh()) {
            // Read only focus for the stopped result. A new node cannot acquire this attempt.
            if (!current()) return Result.UNPROVEN
            val after = focus(deadline)
            return if (current() && after != null && after.token != token) Result.MOVED
                else Result.UNPROVEN
        }
        val pressed = synchronized(attempted) {
            if (!current()) return Result.UNPROVEN
            if (token in attempted || attempted.size >= MAX_CLICKS) return Result.REPEATED
            attempted.add(token)
            try { bound.click() } catch (_: RuntimeException) { false }
        }
        if (!pressed) return Result.PRESS_REFUSED
        val closeBy = minOf(deadline, now() + CLOSE_TIMEOUT_MS)
        while (alive() && now() < closeBy) {
            val front = focus(closeBy)
            if (alive() && now() < closeBy && front != null && front.token != token) return Result.CLOSED
            val remaining = closeBy - now()
            if (remaining > 0) sleep(minOf(POLL_MS, remaining))
        }
        return Result.NOT_CLOSED
    }

    companion object {
        const val MAX_CLICKS = 4
        const val CLOSE_TIMEOUT_MS = 3_000L
        const val POLL_MS = 100L
    }
}
