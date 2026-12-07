/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

/**
 * Authored Hide the keyboard on the runner. The native clear-focus route runs only on a device
 * build whose exact fingerprint was qualified; none is, so every native Hide refuses before it acts.
 */
object KeyboardHidePolicy {
    const val CAPABILITY = "QA_KEYBOARD_HIDE_V1"
    const val STATE_COMMAND = "qaKeyboardState"
    const val HIDE_COMMAND = "qaKeyboardHide"
    const val UNAVAILABLE = "KEYBOARD_HIDE_UNAVAILABLE"
    const val CONTEXT_CHANGED = "ACTION_CONTEXT_CHANGED"
    const val MAX_BUDGET_MS = 10_000L

    val QUALIFIED_FINGERPRINTS: Set<String> = emptySet()

    fun qualified(fingerprint: String?): Boolean =
        fingerprint != null && fingerprint in QUALIFIED_FINGERPRINTS

    /** The request's own budget: a positive integer no larger than [MAX_BUDGET_MS]; null otherwise. */
    fun budget(value: Any?): Long? {
        val budget = (value as? Int)?.toLong() ?: (value as? Long) ?: return null
        return budget.takeIf { it in 1..MAX_BUDGET_MS }
    }

    /** The window inventory's state only when the system input method agrees; anything else is unknown. */
    fun corroborate(windows: QaHierarchy.ImeState, inputShown: Boolean?): QaHierarchy.ImeState = when {
        windows == QaHierarchy.ImeState.ABSENT && inputShown == false -> QaHierarchy.ImeState.ABSENT
        windows == QaHierarchy.ImeState.SHOWN && inputShown == true -> QaHierarchy.ImeState.SHOWN
        else -> QaHierarchy.ImeState.UNKNOWN
    }

    /** The app alone in front with the same focused top window the paired screen read saw. */
    fun sameFocusedWindow(windows: List<QaHierarchy.RawWindow>, appPackage: String, windowId: Int): Boolean {
        val app = QaHierarchy.front(windows, appPackage) as? QaHierarchy.Front.App ?: return false
        return QaHierarchy.focusedTop(app)?.id == windowId
    }

    /** Both keyboard verbs act only for the runner's own admitted app and device. */
    fun ownedTarget(appId: String?, deviceId: String?, authorityApp: String, authorityDevice: String): Boolean =
        appId == authorityApp && deviceId == authorityDevice
}
