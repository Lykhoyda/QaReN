/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

/**
 * Whether one interactive-window sample, taken at an existing global input call, lets that input
 * reach the app under test. Framework-free so it is unit-testable on the JVM.
 */
internal object AndroidInputFront {
    data class Window(
        val owner: String?,
        val layer: Int,
        val focused: Boolean,
        val application: Boolean,
        val defaultDisplay: Boolean,
        val bounds: QaHierarchy.Bounds? = null,
        val ordinaryKeyboard: Boolean = false,
    )

    fun allowsKeyInput(windows: List<Window>, appId: String): Boolean =
        focusedApp(windows, appId) != null

    enum class KeyOwner(val wire: String) { APP("app"), FOREIGN("foreign"), UNKNOWN("unknown") }

    // Who the accessibility sample says holds key focus: only one focused window can name an owner.
    fun keyOwner(windows: List<Window>, appId: String): KeyOwner {
        val window = windows.singleOrNull { it.focused } ?: return KeyOwner.UNKNOWN
        return when {
            window.owner == null -> KeyOwner.UNKNOWN
            window.owner != appId -> KeyOwner.FOREIGN
            window.application && window.defaultDisplay -> KeyOwner.APP
            else -> KeyOwner.UNKNOWN
        }
    }

    // Who WindowManager's current focus names; an unread or unparsed focus line names no one.
    fun keyOwner(focus: PlayProtectPrompt.Focus?, appId: String): KeyOwner = when {
        focus == null -> KeyOwner.UNKNOWN
        focus.owner == appId -> KeyOwner.APP
        else -> KeyOwner.FOREIGN
    }

    fun allowsBack(accessibility: KeyOwner, windowManager: KeyOwner): Boolean =
        accessibility == KeyOwner.APP && windowManager == KeyOwner.APP

    // The touch must land on the app's window; a higher window that may cover it blocks it, unless it
    // is the app's own or a readable input method; unusable cover geometry cannot prove the region clear.
    fun allowsTouchInput(
        windows: List<Window>,
        appId: String,
        touchRegion: QaHierarchy.Bounds?,
    ): Boolean {
        if (touchRegion == null || touchRegion.isEmpty) return false
        val window = focusedApp(windows, appId) ?: return false
        if (window.bounds?.intersects(touchRegion) != true) return false
        return windows.none { cover ->
            cover.defaultDisplay && cover.layer > window.layer &&
                cover.owner != appId && !(cover.owner != null && cover.ordinaryKeyboard) &&
                (cover.bounds?.takeUnless { it.isEmpty }?.intersects(touchRegion) != false)
        }
    }

    // UiObject2 pinches inside a node's visible bounds less this fraction of each side, moving its two
    // pointers to or from that inner area's opposite corners.
    const val PINCH_MARGIN = 0.1f

    // The region a pinch on a node with these visible bounds touches, far corner pixels included.
    fun pinchArea(visible: QaHierarchy.Bounds): QaHierarchy.Bounds {
        if (visible.isEmpty) return visible
        val dx = ((visible.right - visible.left) * PINCH_MARGIN).toInt()
        val dy = ((visible.bottom - visible.top) * PINCH_MARGIN).toInt()
        return QaHierarchy.Bounds(visible.left + dx, visible.top + dy, visible.right - dx + 1, visible.bottom - dy + 1)
    }

    private fun focusedApp(windows: List<Window>, appId: String): Window? =
        windows.singleOrNull { it.focused }?.takeIf {
            it.owner == appId && it.application && it.defaultDisplay
        }
}
