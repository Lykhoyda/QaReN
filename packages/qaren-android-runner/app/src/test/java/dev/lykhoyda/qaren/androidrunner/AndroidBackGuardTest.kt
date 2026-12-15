/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import dev.lykhoyda.qaren.androidrunner.AndroidInputFront.KeyOwner
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidBackGuardTest {
    private val app = "dev.qaren.testfixture"

    private fun window(
        owner: String? = app,
        focused: Boolean = true,
        application: Boolean = true,
        defaultDisplay: Boolean = true,
    ) = AndroidInputFront.Window(owner, 1, focused, application, defaultDisplay)

    private fun focus(owner: String) = PlayProtectPrompt.Focus("a0", owner, "MainActivity")

    @Test
    fun theAccessibilitySampleNamesTheAppOnlyForItsOneFocusedDefaultDisplayApplicationWindow() {
        assertEquals(KeyOwner.APP, AndroidInputFront.keyOwner(listOf(window(), window("other", focused = false)), app))
        assertEquals(KeyOwner.FOREIGN, AndroidInputFront.keyOwner(listOf(window(focused = false), window(PlayProtectPrompt.OWNER)), app))
        assertEquals(KeyOwner.UNKNOWN, AndroidInputFront.keyOwner(listOf(window(focused = false)), app))
        assertEquals(KeyOwner.UNKNOWN, AndroidInputFront.keyOwner(listOf(window(), window("other")), app))
        assertEquals(KeyOwner.UNKNOWN, AndroidInputFront.keyOwner(listOf(window(owner = null)), app))
        assertEquals(KeyOwner.UNKNOWN, AndroidInputFront.keyOwner(listOf(window(application = false)), app))
        assertEquals(KeyOwner.UNKNOWN, AndroidInputFront.keyOwner(listOf(window(defaultDisplay = false)), app))
        assertEquals(KeyOwner.UNKNOWN, AndroidInputFront.keyOwner(emptyList(), app))
    }

    @Test
    fun theWindowManagerFocusNamesTheAppOnlyForItsOwnComponent() {
        assertEquals(KeyOwner.APP, AndroidInputFront.keyOwner(focus(app), app))
        assertEquals(KeyOwner.FOREIGN, AndroidInputFront.keyOwner(focus(PlayProtectPrompt.OWNER), app))
        assertEquals(KeyOwner.FOREIGN, AndroidInputFront.keyOwner(focus("$app.other"), app))
        assertEquals(KeyOwner.UNKNOWN, AndroidInputFront.keyOwner(null as PlayProtectPrompt.Focus?, app))
    }

    @Test
    fun aBackLeavesOnlyWhenBothReadsNameTheApp() {
        assertTrue(AndroidInputFront.allowsBack(KeyOwner.APP, KeyOwner.APP))
        for (accessibility in KeyOwner.values()) for (windowManager in KeyOwner.values()) {
            if (accessibility == KeyOwner.APP && windowManager == KeyOwner.APP) continue
            assertFalse("$accessibility/$windowManager", AndroidInputFront.allowsBack(accessibility, windowManager))
        }
        assertEquals(listOf("app", "foreign", "unknown"), KeyOwner.values().map { it.wire })
    }
}
