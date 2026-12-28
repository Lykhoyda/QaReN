/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import android.graphics.Rect
import android.os.Build
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.fail

internal fun awaitState(description: String, ready: () -> Boolean) {
    val deadline = SystemClock.uptimeMillis() + 15_000
    do {
        if (ready()) return
        SystemClock.sleep(50)
    } while (SystemClock.uptimeMillis() < deadline)
    fail("Timed out waiting for $description")
}

// A place read while the fixture still slides in is wrong by the time a fill or a tap uses it.
// Android can report the final bounds before the launch slide even starts. Require
// a quiet interval and restart it on transitions between polls, not just visible drift.
internal fun awaitFixtureWindow() {
    var previous: Pair<Int, Long>? = null
    var alignedSince = 0L
    awaitState("the full-screen fixture to settle") {
        val current = alignedWindow()
        val now = SystemClock.uptimeMillis()
        if (current != previous) {
            previous = current
            alignedSince = now
        }
        current != null && now - alignedSince >= 500
    }
}

private fun alignedWindow(): Pair<Int, Long>? {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    val automation = instrumentation.uiAutomation
    if (Build.VERSION.SDK_INT >= 34) automation.clearCache()
    val window = automation.windows.firstOrNull {
        it.type == AccessibilityWindowInfo.TYPE_APPLICATION && it.isActive && it.isFocused
    } ?: return null
    val root = window.root ?: return null
    try {
        if (root.packageName?.toString() != instrumentation.context.packageName) return null
        if (Build.VERSION.SDK_INT < 34) return window.id to 0L
        if (!root.refresh()) return null
        val local = Rect().also(root::getBoundsInWindow)
        if (Rect().also(window::getBoundsInScreen) != local || Rect().also(root::getBoundsInScreen) != local) return null
        return window.id to window.transitionTimeMillis
    } finally {
        root.release()
    }
}

internal fun AccessibilityNodeInfo.release() {
    @Suppress("DEPRECATION")
    if (Build.VERSION.SDK_INT < 33) recycle()
}
