/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import org.junit.Assert.*
import org.junit.Test

class PlayProtectPromptTest {
    private val owner = "com.android.vending"
    private val decline = QaHierarchy.Bounds(10, 70, 50, 95)
    private val send = QaHierarchy.Bounds(10, 20, 50, 60)

    private fun node(
        text: String? = null,
        bounds: QaHierarchy.Bounds? = null,
        ownerPackage: String = owner,
        clickable: Boolean = false,
        enabled: Boolean = true,
        children: List<QaHierarchy.RawNode?> = emptyList(),
    ) = QaHierarchy.RawNode(
        "android.widget.Button", text, null, null, ownerPackage, bounds, enabled, true,
        false, false, false, false, children, clickable = clickable,
    )

    private fun tree(vararg children: QaHierarchy.RawNode?) = node(children = children.toList())
    private fun sendControl() = node("Send this time", send, clickable = true)

    @Test
    fun K1_bindsClickableParentOfSingleTextChild() {
        val target = PlayProtectPrompt.declineTarget(tree(
            sendControl(),
            node(bounds = decline, clickable = true, children = listOf(tree(node("Don’t send", decline)))),
        ))
        assertEquals(PlayProtectPrompt.Target(listOf(1), decline), target)
    }

    @Test
    fun K2_rejectsDuplicateWrongOwnerOrMissingNode() {
        val button = node("Don't send", decline, clickable = true)
        assertNull(PlayProtectPrompt.declineTarget(tree(sendControl(), button, node("DON'T SEND"))))
        assertNull(PlayProtectPrompt.declineTarget(tree(sendControl(), button, node(ownerPackage = "android"))))
        assertNull(PlayProtectPrompt.declineTarget(tree(sendControl(), button, null)))
    }

    @Test
    fun K3_requiresSendControlAndUniqueUncoveredDecline() {
        val button = node("DON’T SEND", decline, clickable = true)
        assertNull(PlayProtectPrompt.declineTarget(tree(node("Scan app", send, clickable = true), button)))
        assertNull(PlayProtectPrompt.declineTarget(tree(sendControl(), button, node("Other", decline, clickable = true))))
        assertNull(PlayProtectPrompt.declineTarget(tree(sendControl(), button.copy(enabled = false))))
        assertNull(PlayProtectPrompt.declineTarget(tree(sendControl(), button.copy(visibleToUser = false))))
        assertNull(PlayProtectPrompt.declineTarget(tree(sendControl(), button.copy(
            children = listOf(node("Other", decline, clickable = true)),
        ))))
    }

    @Test
    fun K11_sendAncestorIsNotAnIndependentSubmitControl() {
        val button = node("Don't send", decline, clickable = true)
        val wrapper = node("Send this time", QaHierarchy.Bounds(0, 0, 100, 100), clickable = true,
            children = listOf(button))
        assertNull(PlayProtectPrompt.declineTarget(tree(wrapper)))
        assertNotNull(PlayProtectPrompt.declineTarget(tree(wrapper, sendControl())))
        val nested = node(null, QaHierarchy.Bounds(0, 0, 100, 100), clickable = true, children = listOf(
            node("Don't send", decline),
            node(null, QaHierarchy.Bounds(60, 0, 100, 10), clickable = true, children = listOf(
                node("Send", QaHierarchy.Bounds(60, 0, 100, 10)),
            )),
        ))
        assertNull(PlayProtectPrompt.declineTarget(tree(nested)))
    }

    @Test
    fun K13_acceptsGooglesSpellingsAndRejectsNearMisses() {
        fun prompt(declineText: String, sendText: String) = PlayProtectPrompt.declineTarget(tree(
            node(sendText, send, clickable = true),
            node(declineText, decline, clickable = true),
        ))
        for (declineText in listOf("Don't send", "Don’t send", "DON'T SEND", "DON’T SEND")) {
            for (sendText in listOf(
                "Send", "SEND", "Send this time", "SEND THIS TIME",
                "Always send unknown apps", "ALWAYS SEND UNKNOWN APPS",
            )) {
                assertEquals(PlayProtectPrompt.Target(listOf(1), decline), prompt(declineText, sendText))
            }
        }
        for (declineText in listOf("Dont send", "Don't send ", "Do not send", "Cancel")) {
            assertNull(prompt(declineText, "Send"))
        }
        for (sendText in listOf("Send now", "Sent", "Scan app", "Install anyway")) {
            assertNull(prompt("Don't send", sendText))
        }
    }

    @Test
    fun K14_focusReadKeepsOnlyTheFirstBoundedFocusLine() {
        val focus = "mCurrentFocus=Window{abc u0 com.android.vending/x.PlayProtectDialogsActivity}"
        val long = "Window #2 " + "x".repeat(600)
        var now = 0L
        fun read(text: String, deadline: Long = 1_000) =
            PlayProtectPrompt.readFocusLine(text.byteInputStream(), deadline, { now }, { now += it })
        assertEquals(focus, read("Window #1 private title\n$focus\nmCurrentFocus=Window{def u0 a/b}\n"))
        assertEquals(focus, read("$long\n  $focus"))
        assertNull(read("no focus here\n"))
        assertNull(read("mCurrentFocus=" + "x".repeat(600) + "\n$focus\n"))
        val stalled = object : java.io.InputStream() {
            override fun read(): Int = throw AssertionError("blocking read")
            override fun available(): Int = 0
        }
        now = 0
        assertNull(PlayProtectPrompt.readFocusLine(stalled, 300, { now }, { now += it }))
        assertTrue(now >= 300)
    }

    @Test
    fun K4_checksOwnerActivityAndWindowToken() {
        val line = "mCurrentFocus=Window{abc u0 com.android.vending/dev.qaren.fixture.PlayProtectDialogsActivity}"
        assertTrue(PlayProtectPrompt.focus(line)!!.matchesPrompt("abc"))
        assertFalse(PlayProtectPrompt.focus(line)!!.matchesPrompt("def"))
        assertFalse(PlayProtectPrompt.focus(line.replace("com.android.vending", "dev.test"))!!.matchesPrompt("abc"))
        assertFalse(PlayProtectPrompt.focus(line.replace("PlayProtectDialogsActivity", "ReviewActivity"))!!.matchesPrompt("abc"))
        assertNull(PlayProtectPrompt.focus("mCurrentFocus=null"))
    }
}

class PlayProtectDeclineTest {
    private var now = 0L
    private var buttons = 0
    private val guard = PlayProtectDecline { now }
    private fun decline(
        token: String,
        closes: Boolean = true,
        refresh: Boolean = true,
        throwClick: Boolean = false,
        delayRefresh: Long = 0,
    ): PlayProtectDecline.Result {
        val deadline = now + 800
        var attempted = false
        return guard.run(
            token, deadline, { true },
            prove = {
                PlayProtectDecline.BoundDecline(
                    refresh = { now += delayRefresh; refresh },
                    click = {
                        attempted = true
                        buttons++
                        if (throwClick) throw IllegalStateException("fixture private title")
                        true
                    },
                )
            },
            focus = {
                if (attempted && closes) PlayProtectPrompt.Focus("abc", "dev.qa.app", "Main")
                else PlayProtectPrompt.Focus(token, PlayProtectPrompt.OWNER, PlayProtectPrompt.ACTIVITY)
            },
            sleep = { now += it },
        )
    }

    @Test
    fun K5_repeatedTokensAndFifthWindowCannotClick() {
        for (i in 1..4) assertEquals(PlayProtectDecline.Result.CLOSED, decline(i.toString()))
        assertEquals(PlayProtectDecline.Result.REPEATED, decline("2"))
        assertEquals(PlayProtectDecline.Result.REPEATED, decline("5"))
        assertEquals(4, buttons)
    }

    @Test
    fun K6_noCloseAndUnconfirmedPressSpendTheWindow() {
        assertEquals(PlayProtectDecline.Result.NOT_CLOSED, decline("1", closes = false))
        assertEquals(PlayProtectDecline.Result.PRESS_REFUSED, decline("2", throwClick = true))
        assertEquals(PlayProtectDecline.Result.REPEATED, decline("1"))
        assertEquals(PlayProtectDecline.Result.REPEATED, decline("2"))
        assertEquals(2, buttons)
    }

    @Test
    fun K7_failedRefreshAndExpiredAllowanceDoNotClick() {
        assertEquals(PlayProtectDecline.Result.UNPROVEN, decline("1", refresh = false))
        assertEquals(PlayProtectDecline.Result.UNPROVEN, decline("2", delayRefresh = 800))
        assertEquals(0, buttons)
    }
    @Test
    fun K10_refreshFailureReadsFocusAndKeepsTheReplacementUntouched() {
        var proofReads = 0
        var focusReads = 0
        val result = guard.run(
            "a", 800, { true },
            prove = {
                proofReads++
                PlayProtectDecline.BoundDecline(
                    refresh = { false },
                    click = { buttons++; true },
                )
            },
            focus = {
                focusReads++
                PlayProtectPrompt.Focus("a", PlayProtectPrompt.OWNER, PlayProtectPrompt.ACTIVITY)
            },
            sleep = { now += it },
        )
        assertEquals(PlayProtectDecline.Result.UNPROVEN, result)
        assertEquals(1, proofReads)
        assertEquals(3, focusReads)
        assertEquals(0, buttons)
    }

}

class AndroidInputFrontTest {
    private val app = AndroidInputFront.Window("dev.qa.app", 1, true, true, true, QaHierarchy.Bounds(0, 0, 100, 100))
    private val prompt = AndroidInputFront.Window(PlayProtectPrompt.OWNER, 2, true, true, true)

    // A full-screen app root reaches under the status and navigation bars; the pinch pointers never do.
    @Test
    fun K15_aPinchIsGuardedOnTheAreaItsPointersTouchNotTheWholeRoot() {
        val root = QaHierarchy.Bounds(0, 0, 1080, 1920)
        val screen = app.copy(bounds = root)
        val bars = listOf(QaHierarchy.Bounds(0, 0, 1080, 63), QaHierarchy.Bounds(0, 1794, 1080, 1920))
            .map { AndroidInputFront.Window("com.android.systemui", 3, false, false, true, it) }
        val area = AndroidInputFront.pinchArea(root)
        assertEquals(QaHierarchy.Bounds(108, 192, 973, 1729), area)
        assertFalse(AndroidInputFront.allowsTouchInput(listOf(screen) + bars, "dev.qa.app", root))
        assertTrue(AndroidInputFront.allowsTouchInput(listOf(screen) + bars, "dev.qa.app", area))
        val inside = prompt.copy(focused = false, bounds = QaHierarchy.Bounds(900, 1600, 1000, 1700))
        assertFalse(AndroidInputFront.allowsTouchInput(listOf(screen, inside) + bars, "dev.qa.app", area))
        assertFalse(AndroidInputFront.allowsTouchInput(listOf(screen, inside.copy(owner = null)) + bars, "dev.qa.app", area))
        assertFalse(AndroidInputFront.allowsTouchInput(listOf(screen, inside.copy(bounds = null)) + bars, "dev.qa.app", area))
        val corner = prompt.copy(focused = false, bounds = QaHierarchy.Bounds(972, 192, 1080, 300))
        assertFalse(AndroidInputFront.allowsTouchInput(listOf(screen, corner) + bars, "dev.qa.app", area))
        assertFalse(AndroidInputFront.allowsTouchInput(listOf(screen.copy(focused = false), prompt) + bars, "dev.qa.app", area))
        val flat = QaHierarchy.Bounds(10, 10, 10, 50)
        assertFalse(AndroidInputFront.allowsTouchInput(listOf(screen), "dev.qa.app", AndroidInputFront.pinchArea(flat)))
    }

    @Test
    fun K8_blocksIntersectingForeignOrUnknownCoversAndKeepsTheOrdinaryIme() {
        val touch = QaHierarchy.Bounds(10, 10, 40, 40)
        val away = QaHierarchy.Bounds(50, 50, 90, 90)
        val cover = prompt.copy(focused = false, bounds = touch)
        val ime = cover.copy(owner = "dev.qa.ime", application = false, ordinaryKeyboard = true)
        assertTrue(AndroidInputFront.allowsTouchInput(listOf(app, ime), "dev.qa.app", touch))
        assertTrue(AndroidInputFront.allowsTouchInput(listOf(app, cover.copy(bounds = away)), "dev.qa.app", touch))
        assertTrue(AndroidInputFront.allowsTouchInput(listOf(app, cover.copy(owner = app.owner)), "dev.qa.app", touch))
        assertFalse(AndroidInputFront.allowsTouchInput(listOf(app.copy(focused = false), prompt), "dev.qa.app", touch))
        assertFalse(AndroidInputFront.allowsTouchInput(listOf(app.copy(bounds = away)), "dev.qa.app", touch))
        assertFalse(AndroidInputFront.allowsTouchInput(listOf(app.copy(bounds = null)), "dev.qa.app", touch))
        assertFalse(AndroidInputFront.allowsTouchInput(listOf(app, cover), "dev.qa.app", touch))
        assertFalse(AndroidInputFront.allowsTouchInput(listOf(app, cover.copy(owner = "dev.qa.cover")), "dev.qa.app", touch))
        assertFalse(AndroidInputFront.allowsTouchInput(listOf(app, cover.copy(owner = null)), "dev.qa.app", touch))
        assertFalse(AndroidInputFront.allowsTouchInput(listOf(app, ime.copy(owner = null)), "dev.qa.app", touch))
        for (unusable in listOf(
            null,
            QaHierarchy.Bounds(0, 0, 0, 0),
            QaHierarchy.Bounds(20, 20, 10, 10),
        )) {
            assertFalse(AndroidInputFront.allowsTouchInput(listOf(app, cover.copy(bounds = unusable)), "dev.qa.app", touch))
        }
    }

    @Test
    fun K9_absentDuplicateOrOtherDisplayFocusCannotAuthorizeGlobalInput() {
        assertFalse(AndroidInputFront.allowsKeyInput(emptyList(), "dev.qa.app"))
        assertFalse(AndroidInputFront.allowsKeyInput(listOf(app, prompt), "dev.qa.app"))
        assertFalse(AndroidInputFront.allowsKeyInput(listOf(app.copy(defaultDisplay = false)), "dev.qa.app"))
        assertFalse(AndroidInputFront.allowsKeyInput(listOf(app.copy(owner = null)), "dev.qa.app"))
    }
    @Test
    fun K12_touchWithoutGeometryCannotUseTheKeyProof() {
        val windows = listOf(app)
        assertTrue(AndroidInputFront.allowsKeyInput(windows, "dev.qa.app"))
        assertFalse(AndroidInputFront.allowsTouchInput(windows, "dev.qa.app", null))
        assertFalse(AndroidInputFront.allowsTouchInput(windows, "dev.qa.app", QaHierarchy.Bounds(0, 0, 0, 0)))
    }

}
