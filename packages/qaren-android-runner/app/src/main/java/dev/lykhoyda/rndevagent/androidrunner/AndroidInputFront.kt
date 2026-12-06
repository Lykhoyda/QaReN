/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.rndevagent.androidrunner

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

    private fun focusedApp(windows: List<Window>, appId: String): Window? =
        windows.singleOrNull { it.focused }?.takeIf {
            it.owner == appId && it.application && it.defaultDisplay
        }
}
