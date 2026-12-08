/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import dev.lykhoyda.qaren.androidrunner.QaHierarchy.Bounds
import dev.lykhoyda.qaren.androidrunner.QaHierarchy.ImeState
import dev.lykhoyda.qaren.androidrunner.QaHierarchy.RawWindow
import dev.lykhoyda.qaren.androidrunner.QaHierarchy.WindowKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class KeyboardHideTest {
    private val app = "com.example.app"
    private val full = Bounds(0, 0, 1080, 2400)
    private val keyboardBounds = Bounds(0, 1500, 1080, 2400)

    private fun appWindow(id: Int = 1, layer: Int = 3, focused: Boolean = true, bounds: Bounds = full) =
        RawWindow(id, WindowKind.APPLICATION, layer, app, bounds, null, focused)

    private fun ime(bounds: Bounds = keyboardBounds, layer: Int = 9) =
        RawWindow(7, WindowKind.INPUT_METHOD, layer, "com.example.ime", bounds)

    @Test fun noInputMethodWindowWithTheFocusedAppAloneIsAbsent() {
        assertEquals(ImeState.ABSENT, QaHierarchy.imeState(listOf(appWindow()), app))
    }

    @Test fun anInputMethodWindowWithRealBoundsIsShown() {
        assertEquals(ImeState.SHOWN, QaHierarchy.imeState(listOf(appWindow(), ime()), app))
    }

    @Test fun anEmptyOrInvertedInputMethodWindowIsNeverShownOrAbsent() {
        assertEquals(ImeState.UNKNOWN, QaHierarchy.imeState(listOf(appWindow(), ime(Bounds(0, 2400, 1080, 2400))), app))
        assertEquals(ImeState.UNKNOWN, QaHierarchy.imeState(listOf(appWindow(), ime(Bounds(0, 2400, 1080, 1500))), app))
        assertEquals(ImeState.UNKNOWN, QaHierarchy.imeState(listOf(appWindow(), ime(), ime(Bounds(0, 0, 0, 0))), app))
    }

    @Test fun anUnreadableInventoryOrNoFocusedAppWindowIsNotAbsent() {
        assertEquals(ImeState.UNKNOWN, QaHierarchy.imeState(null, app))
        assertEquals(ImeState.UNKNOWN, QaHierarchy.imeState(emptyList(), app))
        assertEquals(ImeState.UNKNOWN, QaHierarchy.imeState(listOf(appWindow(focused = false)), app))
        assertEquals(ImeState.UNKNOWN, QaHierarchy.imeState(listOf(appWindow(bounds = Bounds(0, 0, 0, 0))), app))
        assertEquals(
            ImeState.UNKNOWN,
            QaHierarchy.imeState(listOf(appWindow(id = 1, layer = 3), appWindow(id = 2, layer = 3)), app),
        )
    }

    @Test fun aForeignWindowInFrontIsNotTheAppsKeyboardState() {
        val foreign = RawWindow(4, WindowKind.APPLICATION, 5, "com.other", full)
        assertEquals(ImeState.UNKNOWN, QaHierarchy.imeState(listOf(appWindow(), foreign), app))
        assertEquals(ImeState.UNKNOWN, QaHierarchy.imeState(listOf(appWindow(), foreign, ime()), app))
    }

    @Test fun onlyTheTopAppWindowCounts() {
        val windows = listOf(appWindow(id = 1, layer = 2, focused = true), appWindow(id = 2, layer = 4, focused = false))
        assertEquals(ImeState.UNKNOWN, QaHierarchy.imeState(windows, app))
        val front = QaHierarchy.front(windows, app) as QaHierarchy.Front.App
        assertNull(QaHierarchy.focusedTop(front))
    }

    @Test fun aCachedAbsentInventoryIsUnknownWhileTheSystemInputMethodIsShown() {
        assertEquals(ImeState.UNKNOWN, KeyboardHidePolicy.corroborate(ImeState.ABSENT, true))
        assertEquals(ImeState.UNKNOWN, KeyboardHidePolicy.corroborate(ImeState.ABSENT, null))
        assertEquals(ImeState.UNKNOWN, KeyboardHidePolicy.corroborate(ImeState.SHOWN, false))
        assertEquals(ImeState.UNKNOWN, KeyboardHidePolicy.corroborate(ImeState.SHOWN, null))
        assertEquals(ImeState.UNKNOWN, KeyboardHidePolicy.corroborate(ImeState.UNKNOWN, false))
        assertEquals(ImeState.UNKNOWN, KeyboardHidePolicy.corroborate(ImeState.UNKNOWN, true))
        assertEquals(ImeState.ABSENT, KeyboardHidePolicy.corroborate(ImeState.ABSENT, false))
        assertEquals(ImeState.SHOWN, KeyboardHidePolicy.corroborate(ImeState.SHOWN, true))
    }

    @Test fun theStateReadNeedsTheScreenReadsFocusedWindow() {
        assertTrue(KeyboardHidePolicy.sameFocusedWindow(listOf(appWindow(id = 1)), app, 1))
        assertFalse(KeyboardHidePolicy.sameFocusedWindow(listOf(appWindow(id = 1)), app, 2))
        val alert = appWindow(id = 5, layer = 6, focused = true, bounds = Bounds(100, 800, 980, 1600))
        assertFalse(
            KeyboardHidePolicy.sameFocusedWindow(listOf(appWindow(id = 1, focused = false), alert), app, 1),
        )
        assertTrue(
            KeyboardHidePolicy.sameFocusedWindow(listOf(appWindow(id = 1, focused = false), alert), app, 5),
        )
        assertFalse(KeyboardHidePolicy.sameFocusedWindow(listOf(appWindow(id = 1, focused = false)), app, 1))
        val foreign = RawWindow(4, WindowKind.APPLICATION, 5, "com.other", full)
        assertFalse(KeyboardHidePolicy.sameFocusedWindow(listOf(appWindow(id = 1), foreign), app, 1))
    }

    @Test fun theQualifiedFingerprintListShipsEmpty() {
        assertTrue(KeyboardHidePolicy.QUALIFIED_FINGERPRINTS.isEmpty())
        assertFalse(KeyboardHidePolicy.qualified(null))
        assertFalse(KeyboardHidePolicy.qualified(""))
        assertFalse(KeyboardHidePolicy.qualified("google/sdk_gphone64_arm64/emu64a:14/UE1A.230829.036/1:userdebug/dev-keys"))
    }

    @Test fun theBudgetIsAPositiveBoundedInteger() {
        assertEquals(1L, KeyboardHidePolicy.budget(1))
        assertEquals(10_000L, KeyboardHidePolicy.budget(10_000))
        assertNull(KeyboardHidePolicy.budget(0))
        assertNull(KeyboardHidePolicy.budget(-5))
        assertNull(KeyboardHidePolicy.budget(10_001))
        assertNull(KeyboardHidePolicy.budget(1.5))
        assertNull(KeyboardHidePolicy.budget("100"))
        assertNull(KeyboardHidePolicy.budget(null))
    }

    @Test fun bothKeyboardVerbsActOnlyForTheAdmittedAppAndDevice() {
        assertTrue(KeyboardHidePolicy.ownedTarget(app, "emulator-5554", app, "emulator-5554"))
        assertFalse(KeyboardHidePolicy.ownedTarget("com.other", "emulator-5554", app, "emulator-5554"))
        assertFalse(KeyboardHidePolicy.ownedTarget(app, "emulator-5556", app, "emulator-5554"))
        assertFalse(KeyboardHidePolicy.ownedTarget(null, "emulator-5554", app, "emulator-5554"))
        assertFalse(KeyboardHidePolicy.ownedTarget(app, null, app, "emulator-5554"))
    }
}
