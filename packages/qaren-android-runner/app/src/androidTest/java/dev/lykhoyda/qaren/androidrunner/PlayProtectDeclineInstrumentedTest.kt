/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import android.app.Instrumentation
import android.app.UiAutomation
import android.content.Context
import android.content.Intent
import android.graphics.Rect
import android.os.Build
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.util.Log
import android.view.KeyEvent
import android.view.accessibility.AccessibilityWindowInfo
import android.widget.Button
import android.widget.EditText
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.LargeTest
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import fi.iki.elonen.NanoHTTPD
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.util.UUID
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

// PLAY_PROTECT_DECLINE_V1 and the input edge against the debug stand-in prompt. Runs only on an image
// where the stand-in owns com.android.vending; a real Play Store is never touched.
@LargeTest
@RunWith(AndroidJUnit4::class)
class PlayProtectDeclineInstrumentedTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val testPackage: String = instrumentation.context.packageName
    private val dispatcher get() = sharedDispatcher
    private var standIn = false
    private val servers = mutableListOf<CommandServer>()

    @Before
    fun requireStandIn() {
        assumeTrue(resolves(PlayProtectPrompt.OWNER, STAND_IN_ACTIVITY))
        standIn = true
        // The review activity ships with the stand-in's window and reception witnesses; without it they never write.
        assertTrue("the stand-in predates its review activity and witnesses", resolves(PlayProtectPrompt.OWNER, REVIEW_ACTIVITY))
        checkNotNull(dispatcher)
        clearLogs(PlayProtectPrompt.OWNER)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            instrumentation.uiAutomation.grantRuntimePermission(testPackage, SystemDialogInstrumentedTest.PERMISSION)
        }
        launchApp()
    }

    // Only a proven stand-in is stopped; a skipped run leaves the device alone. A synthetic runner a
    // failed test left listening is stopped here, so none outlives its test.
    @After
    fun leave() {
        servers.forEach { it.stop() }
        if (!standIn) return
        shell("am force-stop ${PlayProtectPrompt.OWNER}")
        if (resolves(OTHER_OWNER, STAND_IN_ACTIVITY)) shell("am force-stop $OTHER_OWNER")
        UiDevice.getInstance(instrumentation).pressHome()
    }

    @Test
    fun i1TheOptionalPromptIsDeclinedOnceAndTheSameWindowIsNeverPressedAgain() {
        val token = showPrompt("three")
        assertEquals(PlayProtectDecline.Result.CLOSED, dispatcher.playProtectDecline(token, 4_000) { true })
        assertEquals(PlayProtectDecline.Result.REPEATED, dispatcher.playProtectDecline(token, 4_000) { true })
        assertEquals(listOf("decline"), presses())
        assertEquals(emptyList<String>(), log("input.log"))
    }

    @Test
    fun i2ASameLabelReplacementAtTheSamePathFailsRevalidationAndNeitherControlIsPressed() {
        declinesOnceUnderTheLatch()
        val run = CommandDispatcher(instrumentation)
        val token = showPrompt("three")
        val latch = BeforeRevalidation {
            shell("am start -n ${PlayProtectPrompt.OWNER}/$STAND_IN_ACTIVITY --es layout three --activity-clear-top")
            awaitFocus("the same-label replacement") { it.matchesPrompt(it.token) && it.token != token }
        }
        assertEquals(PlayProtectDecline.Result.MOVED, run.playProtectDecline(token, LATCH_BUDGET_MS, latch))
        assertRefusedAtRevalidation(latch)
        awaitFocus("the untouched replacement") { it.matchesPrompt(it.token) && it.token != token }
        assertEquals(2, windowEvents("open").size)
        assertNoForeignInput()
    }

    @Test
    fun i2BAnotherWindowInsertedBeforeRevalidationKeepsBothWindowsUnpressed() {
        declinesOnceUnderTheLatch()
        val run = CommandDispatcher(instrumentation)
        val token = showPrompt("three")
        val latch = BeforeRevalidation {
            shell("am start -n ${PlayProtectPrompt.OWNER}/$REVIEW_ACTIVITY --es layout three")
            awaitFocus("the inserted window") { it.owner == PlayProtectPrompt.OWNER && it.activity == REVIEW }
        }
        assertEquals(PlayProtectDecline.Result.MOVED, run.playProtectDecline(token, LATCH_BUDGET_MS, latch))
        assertRefusedAtRevalidation(latch)
        assertTrue("the original prompt must still be open under the inserted window", windowListed(token))
        assertEquals(2, windowEvents("open").size)
        assertNoForeignInput()
    }

    @Test
    fun i2CWrongActivityAndMissingDeclineControlAreRefusedWithNoPress() {
        declinesOnceUnderTheLatch()
        val run = CommandDispatcher(instrumentation)
        shell("am start -n ${PlayProtectPrompt.OWNER}/$REVIEW_ACTIVITY --es layout three")
        val review = awaitFocus("the wrong activity") { it.owner == PlayProtectPrompt.OWNER && it.activity == REVIEW }
        assertEquals(PlayProtectDecline.Result.MOVED, run.playProtectDecline(review.token, 4_000) { true })
        for (layout in listOf("blocked", "german")) {
            shell("am force-stop ${PlayProtectPrompt.OWNER}")
            assertEquals(layout, PlayProtectDecline.Result.UNPROVEN, run.playProtectDecline(showPrompt(layout), 4_000) { true })
        }
        assertNoForeignInput()
    }

    @Test
    fun i2DAnotherOwnersIdenticalPromptIsRefusedWithNoPress() {
        assumeTrue(resolves(OTHER_OWNER, STAND_IN_ACTIVITY))
        declinesOnceUnderTheLatch()
        clearLogs(OTHER_OWNER)
        shell("am start -n $OTHER_OWNER/$STAND_IN_ACTIVITY --es layout three")
        val other = awaitFocus("the other owner's prompt") { it.owner == OTHER_OWNER && it.activity == PlayProtectPrompt.ACTIVITY }
        assertEquals(
            PlayProtectDecline.Result.MOVED,
            CommandDispatcher(instrumentation).playProtectDecline(other.token, 4_000) { true },
        )
        assertEquals(emptyList<List<String>>(), rows(OTHER_OWNER, "presses.log"))
        assertEquals(emptyList<List<String>>(), rows(OTHER_OWNER, "input.log"))
        assertNoForeignInput()
    }

    @Test
    fun i2EADeclineForAnotherAppIsRefusedBeforeAnyPress() {
        val run = SyntheticRun()
        assertTrue(run.decline(showPrompt("three")).getBoolean("ok"))
        assertEquals(listOf("decline"), presses())
        clearLogs(PlayProtectPrompt.OWNER)
        val token = showPrompt("three")
        assertEquals("RUNNER_OWNERSHIP_MISMATCH", code(run.decline(token, appId = WRONG_APP)))
        awaitFocus("the unpressed prompt") { it.matchesPrompt(token) }
        assertNoForeignInput()
    }

    @Test
    fun i3TheOriginalFillTokenIsVerifiedOnceAfterTheDeclineAndEveryInterruptionStaysUncertain() {
        val run = CommandDispatcher(instrumentation)
        launchEdgeFixture()
        val value = "qa-784-entry"
        val fill = run.dispatch(fill(PlayProtectEdgeFixtureActivity.FIELD, value, "op-i3-fill"))
        assertTrue(fill.toString(), fill.getJSONObject("data").getBoolean("typed"))
        assertEquals(1, writes("field"))

        assertEquals(PlayProtectDecline.Result.CLOSED, run.playProtectDecline(showPrompt("three"), 4_000) { true })
        assertEquals(listOf("decline"), presses())
        awaitAppFront()
        assertEquals("exact" to true, verify(run, value, "op-i3-fill"))
        assertEquals(1, writes("field"))

        // Same identifier, class, text and position on a new view: the retained node cannot vouch for it.
        remountField()
        val remounted = verify(run, value, "op-i3-fill").first
        assertTrue(remounted, remounted in setOf("unreadable", "target-lost"))

        // A Fill whose focus tap raised the prompt and never reached its write records no binding.
        try {
            run.dispatch(fill(PlayProtectEdgeFixtureActivity.LATE, value, "op-i3-focus"))
            fail("a Fill that reached only its focus tap must refuse")
        } catch (refusal: TypedRunnerException) {
            assertEquals("TEXT_TARGET_FOCUS_FAILED", refusal.code)
        }
        awaitFocus("the prompt the focus tap raised") { it.owner == PlayProtectPrompt.OWNER && it.activity == PlayProtectPrompt.ACTIVITY }
        shell("am force-stop ${PlayProtectPrompt.OWNER}")
        awaitAppFront()
        assertEquals("target-lost", verify(run, value, "op-i3-focus").first)
        assertEquals("target-lost", verify(run, value, "op-i3-fill").first)
        assertEquals(1, writes("field"))
        assertEquals(0, writes("late"))
        assertFalse("prompt-unavailable" in edge())

        // Every generic mutating verb drops the binding even when it touches nothing the Fill wrote.
        val pad = padCenter()
        for ((index, verb) in listOf(
            JSONObject().put("command", "tap").put("x", pad.first).put("y", pad.second),
            JSONObject().put("command", "longPress").put("x", pad.first).put("y", pad.second).put("durationMs", 1_000),
            swipeOnPad(),
            JSONObject().put("command", "back"),
        ).withIndex()) {
            val token = "op-i3-verb-$index"
            run.dispatch(fill(PlayProtectEdgeFixtureActivity.FIELD, "$value-$index", token))
            assertEquals("exact" to true, verify(run, "$value-$index", token))
            assertTrue(run.dispatch(edge(verb)).optBoolean("ok"))
            assertEquals(verb.getString("command"), "target-lost", verify(run, "$value-$index", token).first)
        }
        assertEquals(5, writes("field"))
        assertNoForeignInput(presses = listOf("decline"))
    }

    @Test
    fun i4AnotherWindowTokenIsReportedMovedWithNoPress() {
        showPrompt("three")
        assertEquals(PlayProtectDecline.Result.MOVED, dispatcher.playProtectDecline("0", 4_000) { true })
        assertEquals(emptyList<String>(), presses())
        assertEquals(emptyList<String>(), log("input.log"))
    }

    // The runner reports the prompt closed; another foreign window in front still holds every input.
    @Test
    fun i4BClosingThePromptOntoAnotherForeignWindowStillHoldsTheInputEdge() {
        val point = appPoint()
        val run = CommandDispatcher(instrumentation)
        shell("am start -n ${PlayProtectPrompt.OWNER}/$REVIEW_ACTIVITY --es layout three")
        val review = awaitFocus("the foreign window under the prompt") { it.owner == PlayProtectPrompt.OWNER && it.activity == REVIEW }
        assertEquals(PlayProtectDecline.Result.CLOSED, run.playProtectDecline(showPrompt("three"), 4_000) { true })
        awaitFocus("the foreign window after the close") { it.token == review.token }
        assertEquals(listOf("2"), windowEvents("decline").map { it[2] })
        assertFrontBlocked(run, JSONObject().put("command", "tap").put("x", point.first).put("y", point.second))
        assertEquals(PlayProtectDecline.Result.MOVED, run.playProtectDecline(review.token, 4_000) { true })
        assertNoForeignInput(presses = listOf("decline"))
    }

    @Test
    fun i4CTeardownDuringADeclineReapsTheRunnerAndTheNextRunCarriesNothingOver() {
        val first = SyntheticRun()
        val held = showPrompt("stays")
        val reply = AtomicReference<Result<JSONObject>>()
        val call = thread { reply.set(runCatching { first.decline(held) }) }
        // A call that ends before its press is the failure, not a press that never appears.
        awaitTrue("the decline press") {
            if ("decline" in presses()) return@awaitTrue true
            reply.get()?.let { throw AssertionError("the decline call ended before its press: $it", it.exceptionOrNull()) }
            false
        }
        first.server.stop()
        call.join(15_000)
        assertFalse(call.isAlive)
        // A complete reply must be the close refusal; otherwise only the torn-down transport may end the call.
        reply.get().onSuccess { assertEquals("PLAY_PROTECT_NOT_CLOSED", code(it)) }
            .onFailure { assertTrue("$it", it is IOException) }
        assertRefusesConnections(first.port)
        // Nothing the torn-down run armed fires after its close wait would have ended.
        SystemClock.sleep(PlayProtectDecline.CLOSE_TIMEOUT_MS + 1_000)
        assertNoForeignInput(presses = listOf("decline"))

        shell("am force-stop ${PlayProtectPrompt.OWNER}")
        clearLogs(PlayProtectPrompt.OWNER)
        val second = SyntheticRun()
        val fresh = showPrompt("three")
        assertEquals("RUNNER_OWNERSHIP_MISMATCH", code(second.decline(fresh, bearer = first.capability)))
        assertEquals(PlayProtectDecline.Result.MOVED.code, code(second.decline(held)))
        assertTrue(second.decline(fresh).getBoolean("ok"))
        assertEquals(listOf("1"), windowEvents("decline").map { it[2] })
        assertNoForeignInput(presses = listOf("decline"))
    }

    @Test
    fun i5GuardedInputUnderThePromptSendsNothingAndTheAppAloneStillReceivesIt() {
        val point = appPoint()
        val sent = dispatcher.dispatch(edge(JSONObject().put("command", "tap").put("x", point.first).put("y", point.second)))
        assertTrue(sent.toString(), sent.getJSONObject("data").optBoolean("tapped"))
        showPrompt("stays")
        for (command in listOf(
            JSONObject().put("command", "tap").put("x", point.first).put("y", point.second),
            JSONObject().put("command", "back"),
        )) {
            try {
                dispatcher.dispatch(edge(command))
                fail("${command.getString("command")} must stop at the edge")
            } catch (refusal: TypedRunnerException) {
                assertEquals("QA_FRONT_BLOCKED", refusal.code)
                assertEquals(MutationDisposition.NONE, refusal.mutation)
            }
        }
        assertEquals(emptyList<String>(), log("input.log"))
    }

    // Each global verb reaches the app alone; the same verb with the prompt raised right before its window
    // sample sends nothing, to either app.
    @Test
    fun i5AEachGlobalVerbStopsWithNothingSentWhenThePromptArrivesBeforeItsCheck() {
        val latch = SampleLatch(instrumentation)
        val run = CommandDispatcher(latch)
        val cases = listOf(
            Triple("tap", { tapOnPad() }, listOf("tap")),
            Triple("longPress", { longPressOnPad() }, listOf("long")),
            Triple("swipe", { swipeOnPad() }, listOf("scroll")),
            Triple("back", { JSONObject().put("command", "back") }, listOf("back-key", "back")),
            Triple("type", { typeKeys("op-i5-key") }, listOf("tap", "key", "key")),
        )
        var calibrated = false
        for ((name, command, received) in cases) {
            launchEdgeFixture()
            assertTrue(name, run.dispatch(edge(command())).optBoolean("ok"))
            assertEquals(name, received, gestures())
            assertNoForeignInput()

            launchEdgeFixture()
            latch.raisePromptAt(latch.samples + 1)
            assertFrontBlocked(run, command(), name)
            assertEquals(name, 1, latch.fired)
            assertEquals(name, emptyList<String>(), edge())
            assertNoForeignInput()
            if (!calibrated) {
                // The stand-in's own key witness counts a deliberate key, so its zero above is not vacuous.
                UiDevice.getInstance(instrumentation).pressKeyCode(KeyEvent.KEYCODE_A)
                awaitTrue("the stand-in key witness") { rows(PlayProtectPrompt.OWNER, "reception.log").map { it[1] } == listOf("key") }
                calibrated = true
            }
            shell("am force-stop ${PlayProtectPrompt.OWNER}")
            clearLogs(PlayProtectPrompt.OWNER)
        }
    }

    // Kept apart so a pinch outcome never hides the other verbs' results.
    @Test
    fun i5BPinchReachesTheAppAloneAndStopsWithNothingSentWhenThePromptArrivesBeforeItsCheck() {
        val latch = SampleLatch(instrumentation)
        val run = CommandDispatcher(latch)
        val pinch = JSONObject().put("command", "pinch").put("scale", 1.5)
        launchEdgeFixture()
        // A refused positive names the windows listed right after it, keeping the refusal as the cause.
        val sent = runCatching { run.dispatch(edge(JSONObject(pinch.toString()))) }
        if (sent.getOrNull()?.optBoolean("ok") != true) {
            throw AssertionError("$sent; windows after dispatch: ${runCatching { windowSample() }}", sent.exceptionOrNull())
        }
        assertEquals(listOf("pinch"), gestures())
        launchEdgeFixture()
        latch.raisePromptAt(latch.samples + 1)
        assertFrontBlocked(run, pinch)
        assertEquals(emptyList<String>(), edge())
        assertNoForeignInput()
    }

    // The focus tap was sent before the prompt took focus, so the stopped key is possible and never repeated.
    @Test
    fun i5CAKeyInterruptedAfterItsFocusTapIsPossibleWithNoSecondSend() {
        val latch = SampleLatch(instrumentation)
        val run = CommandDispatcher(latch)
        launchEdgeFixture()
        latch.raisePromptAt(2)
        try {
            run.dispatch(edge(typeKeys("op-i5-interrupted")))
            fail("the key must stop at the edge")
        } catch (refusal: TypedRunnerException) {
            assertEquals("QA_FRONT_BLOCKED", refusal.code)
            assertEquals(MutationDisposition.POSSIBLE, refusal.mutation)
        }
        assertEquals(2, latch.samples)
        assertEquals(listOf("down", "tap"), edge())
        assertNoForeignInput()
    }

    // A node action is scoped by the node's own window: a focused lookalike of another package gets no write
    // and no focus tap, while the app's own exact control is still pressed.
    @Test
    fun i5DAFocusedForeignFillLookalikeIsNeverWrittenAndTheAppsOwnExactControlStaysScoped() {
        val run = CommandDispatcher(instrumentation)
        launchEdgeFixture(focus = PlayProtectEdgeFixtureActivity.FIELD)
        val otherApp = instrumentation.targetContext.packageName
        try {
            run.dispatch(fill(PlayProtectEdgeFixtureActivity.FIELD, "qa-784-lookalike", "op-i5-lookalike", otherApp))
            fail("a Fill into another package's input must stop")
        } catch (refusal: TypedRunnerException) {
            assertEquals("QA_FRONT_BLOCKED", refusal.code)
            assertEquals(MutationDisposition.NONE, refusal.mutation)
        }
        assertEquals(emptyList<String>(), edge())
        val button = UiDevice.getInstance(instrumentation).findObject(By.desc(PlayProtectEdgeFixtureActivity.BUTTON)).visibleBounds
        val pressed = run.dispatch(
            edge(
                JSONObject().put("command", "tap")
                    .put("exactIdentifier", PlayProtectEdgeFixtureActivity.BUTTON)
                    .put("exactType", Button::class.java.name)
                    .put("x", button.centerX())
                    .put("y", button.centerY()),
            ),
        )
        assertEquals(pressed.toString(), "accessibility-action", pressed.getJSONObject("data").getString("method"))
        assertEquals(listOf("click"), edge())
        assertNoForeignInput()
    }

    // A listed soft keyboard whose window lies away from the touch does not stop an app tap. A tap inside the
    // keyboard's bounds would reach the keyboard, so the intersecting-keyboard exemption is JVM-only (K8).
    @Test
    fun i5EAListedKeyboardDisjointFromTheTouchDoesNotStopATapOnTheApp() {
        val run = CommandDispatcher(instrumentation)
        launchEdgeFixture()
        val device = UiDevice.getInstance(instrumentation)
        device.findObject(By.desc(PlayProtectEdgeFixtureActivity.IME)).click()
        val deadline = SystemClock.uptimeMillis() + 5_000
        while (!keyboardListed() && SystemClock.uptimeMillis() < deadline) SystemClock.sleep(100)
        assumeTrue("this image shows no soft keyboard", keyboardListed())
        clearEdge()
        assertTrue(run.dispatch(edge(tapOnPad().put("guardKeyboard", false))).optBoolean("ok"))
        assertEquals(listOf("tap"), gestures())
        assertTrue(keyboardListed())
        assertNoForeignInput()
    }

    // Timing evidence only: the gap from the edge's last window sample to the app's received touch. It is
    // reported, not bounded; a foreign delivery in the gap would be a stop, not a new atomicity requirement.
    @Test
    fun i5FThePostCheckGapIsWitnessedByTheAppAndNoForeignWindowReceivesInput() {
        val latch = SampleLatch(instrumentation)
        val run = CommandDispatcher(latch)
        launchEdgeFixture()
        assertTrue(run.dispatch(edge(tapOnPad())).optBoolean("ok"))
        val returned = SystemClock.uptimeMillis()
        val down = edgeRows().single { it.second == "down" }.first
        val sampled = latch.lastSampleAt
        assertTrue("sample $sampled, touch $down, return $returned", sampled in 1..down && down <= returned)
        Log.i(TAG, "post-check gap ms=${down - sampled}")
        assertNoForeignInput()
    }

    // A scoped Back with the app in front reaches the app once, after both focus reads named it.
    @Test
    fun i6AScopedBackReachesTheAppAloneAfterBothFocusReadsNameIt() {
        launchEdgeFixture()
        val reply = dispatcher.dispatch(edge(JSONObject().put("command", "back")))
        assertTrue(reply.toString(), reply.getJSONObject("data").getBoolean("pressed"))
        val guard = reply.getJSONObject("data").getJSONObject("backGuard")
        assertEquals("app", guard.getString("accessibility"))
        assertEquals("app", guard.getString("windowManager"))
        assertTrue(guard.toString(), guard.getLong("keyAtMs") >= guard.getLong("sampledAtMs"))
        assertEquals(listOf("back-key", "back"), gestures())
        assertNoForeignInput()
    }

    // The prompt takes focus after the accessibility sample and before WindowManager's read: the two reads
    // disagree, so nothing is sent to either window.
    @Test
    fun i6BFocusTakenBetweenTheTwoReadsSendsNoBackAnywhere() {
        val latch = FocusReadLatch(instrumentation)
        launchEdgeFixture()
        try {
            CommandDispatcher(latch).dispatch(edge(JSONObject().put("command", "back")))
            fail("back must stop at its focus reads")
        } catch (refusal: BackGuardRefusal) {
            assertEquals(MutationDisposition.NONE, refusal.mutation)
            assertEquals("app", refusal.guard.getString("accessibility"))
            assertEquals("foreign", refusal.guard.getString("windowManager"))
            assertFalse(refusal.guard.has("keyAtMs"))
        }
        assertEquals(1, latch.fired)
        assertEquals(emptyList<String>(), edge())
        assertNoForeignInput()
    }

    // Another owner's window in front: no Back leaves, for it or for the app.
    @Test
    fun i6CAnotherOwnerFocusedSendsNoBack() {
        assumeTrue(resolves(OTHER_OWNER, STAND_IN_ACTIVITY))
        launchEdgeFixture()
        clearLogs(OTHER_OWNER)
        shell("am start -n $OTHER_OWNER/$STAND_IN_ACTIVITY --es layout three")
        awaitFocus("the other owner's window") { it.owner == OTHER_OWNER }
        try {
            dispatcher.dispatch(edge(JSONObject().put("command", "back")))
            fail("back must stop with another owner in front")
        } catch (refusal: BackGuardRefusal) {
            assertEquals(MutationDisposition.NONE, refusal.mutation)
            assertEquals("foreign", refusal.guard.getString("accessibility"))
            assertFalse(refusal.guard.has("keyAtMs"))
        }
        assertEquals(emptyList<String>(), edge())
        assertEquals(emptyList<List<String>>(), rows(OTHER_OWNER, "reception.log"))
        assertEquals(emptyList<List<String>>(), rows(OTHER_OWNER, "input.log"))
        assertNoForeignInput()
    }

    @Test
    fun c1EachStandInLogReadsAKnownRowResetsEmptyAndFailsWhenMissingOrUnreadable() = proveCarrier(PlayProtectPrompt.OWNER)

    @Test
    fun c2EachOtherOwnerLogReadsAKnownRowResetsEmptyAndFailsWhenMissingOrUnreadable() {
        assumeTrue(resolves(OTHER_OWNER, STAND_IN_ACTIVITY))
        proveCarrier(OTHER_OWNER)
    }

    @Test
    fun c3TheEdgeLogReadsAKnownRowResetsEmptyAndFailsWhenMissingOrUnreadable() = proveCarrier(testPackage)

    // Test-local latch on the decline bind: its third liveness read is the last one before revalidation.
    private class BeforeRevalidation(private val act: () -> Unit) : () -> Boolean {
        var reads = 0
        var fired = 0

        override fun invoke(): Boolean {
            if (++reads == 3) {
                fired++
                act()
            }
            return true
        }
    }

    // Test-local latch on the input edge: the dispatcher's own UiAutomation request for its window sample runs
    // the action first, so the prompt is in front exactly when the edge looks.
    private inner class SampleLatch(private val real: Instrumentation) : Instrumentation() {
        @Volatile var samples = 0
        @Volatile var fired = 0
        @Volatile var lastSampleAt = 0L
        private var raiseAt = 0

        fun raisePromptAt(sample: Int) {
            raiseAt = sample
            fired = 0
        }

        override fun getContext(): Context = real.context
        override fun getTargetContext(): Context = real.targetContext
        override fun getUiAutomation(): UiAutomation {
            sample()
            return real.uiAutomation
        }

        override fun getUiAutomation(flags: Int): UiAutomation {
            sample()
            return real.getUiAutomation(flags)
        }

        private fun sample() {
            if (Thread.currentThread().stackTrace.any {
                    it.className == CommandDispatcher::class.java.name && it.methodName == "inputWindows"
                }
            ) {
                lastSampleAt = SystemClock.uptimeMillis()
                if (++samples == raiseAt) {
                    fired++
                    shell("am start -n ${PlayProtectPrompt.OWNER}/$STAND_IN_ACTIVITY --es layout three")
                    awaitTrue("the prompt in the window list") { focusedWindowOwner() == PlayProtectPrompt.OWNER }
                }
            }
        }
    }

    // Test-local latch on a scoped Back's WindowManager read: the prompt takes focus right before it.
    private inner class FocusReadLatch(private val real: Instrumentation) : Instrumentation() {
        @Volatile var fired = 0

        override fun getContext(): Context = real.context
        override fun getTargetContext(): Context = real.targetContext
        override fun getUiAutomation(): UiAutomation {
            sample()
            return real.uiAutomation
        }

        override fun getUiAutomation(flags: Int): UiAutomation {
            sample()
            return real.getUiAutomation(flags)
        }

        private fun sample() {
            val stack = Thread.currentThread().stackTrace
            if (fired == 0 &&
                stack.any { it.className == CommandDispatcher::class.java.name && it.methodName == "readFocus" } &&
                stack.any { it.className == CommandDispatcher::class.java.name && it.methodName == "scopedBack" }
            ) {
                fired++
                shell("am start -n ${PlayProtectPrompt.OWNER}/$STAND_IN_ACTIVITY --es layout three")
                awaitTrue("the prompt focused") { focusedWindowOwner() == PlayProtectPrompt.OWNER }
            }
        }
    }

    private inner class SyntheticRun(val app: String = testPackage) {
        val capability = UUID.randomUUID().toString()
        val dispatcher = CommandDispatcher(instrumentation)
        val server = CommandServer(
            0,
            null,
            RunnerAuthority(capability, "instance-$capability", "session-$capability", 1L, "synthetic", app),
        )
        val port: Int

        init {
            RunnerRuntime.dispatcher = dispatcher
            server.start(NanoHTTPD.SOCKET_READ_TIMEOUT, false)
            servers += server
            port = server.listeningPort
        }

        // The runner's network policy refuses cleartext HttpURLConnection on API 30, so this one POST to its own
        // loopback server is written over a plain socket; the server, its bearer check and its replies are unchanged.
        fun decline(token: String, appId: String = app, bearer: String = capability): JSONObject {
            val body = JSONObject()
                .put("command", PlayProtectPrompt.COMMAND)
                .put("appBundleId", appId)
                .put("token", token)
                .put("budgetMs", 4_000)
                .put("commandId", "c-${UUID.randomUUID()}")
                .toString().toByteArray(Charsets.UTF_8)
            val head = "POST /command HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nContent-Type: application/json\r\n" +
                "Authorization: Bearer $bearer\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
            val reply = Socket().use { socket ->
                socket.connect(InetSocketAddress("127.0.0.1", port), 2_000)
                socket.soTimeout = 15_000
                socket.getOutputStream().run {
                    write(head.toByteArray(Charsets.US_ASCII))
                    write(body)
                    flush()
                }
                socket.getInputStream().readBytes().toString(Charsets.UTF_8)
            }
            if (reply.isEmpty()) throw IOException("the runner closed the connection without a reply")
            val (status, json) = reply.split("\r\n\r\n", limit = 2).also { assertEquals(reply, 2, it.size) }
            assertTrue(status, Regex("HTTP/1\\.1 (200|401) .*").matches(status.substringBefore("\r\n")))
            return JSONObject(json)
        }
    }

    // The matched control for an I2 refusal: the same latch on an unchanged prompt closes it with one press.
    private fun declinesOnceUnderTheLatch() {
        val latch = BeforeRevalidation {}
        val result = CommandDispatcher(instrumentation).playProtectDecline(showPrompt("three"), LATCH_BUDGET_MS, latch)
        assertEquals(PlayProtectDecline.Result.CLOSED, result)
        assertEquals(1, latch.fired)
        assertEquals(listOf("decline"), presses())
        assertEquals(1, windowEvents("decline").size)
        shell("am force-stop ${PlayProtectPrompt.OWNER}")
        clearLogs(PlayProtectPrompt.OWNER)
    }

    // Refused by the failed revalidation: one focus read follows it, and nothing else is read or pressed.
    private fun assertRefusedAtRevalidation(latch: BeforeRevalidation) {
        assertEquals(1, latch.fired)
        assertEquals(5, latch.reads)
    }

    private fun assertNoForeignInput(presses: List<String> = emptyList()) {
        assertEquals(presses, presses())
        assertEquals(presses.size, windowEvents("decline").size)
        assertEquals(emptyList<String>(), log("input.log"))
        assertEquals(emptyList<List<String>>(), rows(PlayProtectPrompt.OWNER, "reception.log"))
    }

    private fun assertFrontBlocked(run: CommandDispatcher, command: JSONObject, name: String = command.getString("command")) {
        try {
            run.dispatch(edge(command))
            fail("$name must stop at the edge")
        } catch (refusal: TypedRunnerException) {
            assertEquals(name, "QA_FRONT_BLOCKED", refusal.code)
            assertEquals(name, MutationDisposition.NONE, refusal.mutation)
        }
    }

    private fun assertRefusesConnections(port: Int) {
        try {
            Socket().use { it.connect(InetSocketAddress("127.0.0.1", port), 1_000) }
        } catch (_: IOException) {
            return
        }
        fail("the torn-down runner still accepts connections")
    }

    private fun edge(command: JSONObject): JSONObject =
        command.put("appBundleId", command.optString("appBundleId").ifBlank { testPackage }).put("qaFrontEdge", true)

    private fun fill(identifier: String, text: String, token: String, app: String = testPackage): JSONObject {
        val bounds = UiDevice.getInstance(instrumentation).findObject(By.desc(identifier)).visibleBounds
        return edge(
            JSONObject()
                .put("command", "fill")
                .put("appBundleId", app)
                .put("text", text)
                .put("snapshotIdentifier", identifier)
                .put("snapshotElementType", EditText::class.java.name)
                .put(
                    "targetBounds",
                    JSONObject().put("x", bounds.left).put("y", bounds.top)
                        .put("width", bounds.width()).put("height", bounds.height()),
                )
                .put("operationToken", token),
        )
    }

    private fun typeKeys(token: String): JSONObject =
        fill(PlayProtectEdgeFixtureActivity.KEYS, "ab", token).put("command", "type")

    private fun verify(run: CommandDispatcher, text: String, token: String): Pair<String, Boolean> {
        val data = run.dispatch(
            JSONObject()
                .put("command", "verifyInput")
                .put("text", text)
                .put("operationToken", token)
                .put("appBundleId", testPackage)
                .put("qaReadOnly", true)
                .put("qaFrontEdge", true),
        ).getJSONObject("data")
        return data.getString("verifyVerdict") to data.getBoolean("verifyStable")
    }

    private fun padCenter(): Pair<Int, Int> {
        val pad = UiDevice.getInstance(instrumentation).findObject(By.desc(PlayProtectEdgeFixtureActivity.PAD)).visibleBounds
        return pad.centerX() to pad.centerY()
    }

    private fun tapOnPad(): JSONObject {
        val (x, y) = padCenter()
        return JSONObject().put("command", "tap").put("x", x).put("y", y)
    }

    private fun longPressOnPad(): JSONObject = tapOnPad().put("command", "longPress").put("durationMs", 1_000)

    private fun swipeOnPad(): JSONObject {
        val pad = UiDevice.getInstance(instrumentation).findObject(By.desc(PlayProtectEdgeFixtureActivity.PAD)).visibleBounds
        return JSONObject().put("command", "swipe")
            .put("x1", pad.centerX()).put("y1", pad.top + pad.height() * 3 / 4)
            .put("x2", pad.centerX()).put("y2", pad.top + pad.height() / 4)
            .put("durationMs", 300)
    }

    // API 30 attributes a start to the caller context's base package, which must own the process uid.
    private fun launchApp() {
        instrumentation.targetContext.startActivity(
            Intent()
                .setClassName(testPackage, SystemDialogFixtureActivity::class.java.name)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
        )
        assertTrue(
            UiDevice.getInstance(instrumentation)
                .wait(Until.hasObject(By.text(SystemDialogFixtureActivity.TITLE)), 10_000),
        )
    }

    private fun launchEdgeFixture(focus: String? = null) {
        clearEdge()
        val intent = Intent()
            .setClassName(testPackage, PlayProtectEdgeFixtureActivity::class.java.name)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        focus?.let { intent.putExtra(PlayProtectEdgeFixtureActivity.EXTRA_FOCUS, it) }
        instrumentation.targetContext.startActivity(intent)
        assertTrue(
            UiDevice.getInstance(instrumentation)
                .wait(Until.hasObject(By.desc(PlayProtectEdgeFixtureActivity.PAD)), 10_000),
        )
        awaitAppFront()
        clearEdge()
    }

    private fun remountField() {
        instrumentation.targetContext.startActivity(
            Intent()
                .setClassName(testPackage, PlayProtectEdgeFixtureActivity::class.java.name)
                .putExtra(PlayProtectEdgeFixtureActivity.EXTRA_REMOUNT, true)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        )
        awaitTrue("the remounted field") { "remount" in edge() }
        awaitAppFront()
    }

    private fun appPoint(): Pair<Int, Int> {
        val title = UiDevice.getInstance(instrumentation).findObject(By.text(SystemDialogFixtureActivity.TITLE))
        val bounds = title.visibleBounds
        return bounds.centerX() to bounds.centerY()
    }

    private fun showPrompt(layout: String): String {
        shell("am start -n ${PlayProtectPrompt.OWNER}/$STAND_IN_ACTIVITY --es layout $layout")
        return awaitFocus("the stand-in prompt") {
            it.owner == PlayProtectPrompt.OWNER && it.activity == PlayProtectPrompt.ACTIVITY
        }.token
    }

    private fun awaitFocus(what: String, accept: (PlayProtectPrompt.Focus) -> Boolean): PlayProtectPrompt.Focus {
        var focus: PlayProtectPrompt.Focus? = null
        awaitTrue(what) {
            focus = shell(CommandDispatcher.FOCUS_DUMP).lines().firstNotNullOfOrNull { PlayProtectPrompt.focus(it) }
            focus?.let(accept) == true
        }
        return checkNotNull(focus)
    }

    private fun awaitAppFront() = awaitTrue("the app in front") { focusedWindowOwner() == testPackage }

    private fun awaitTrue(what: String, condition: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 10_000
        while (SystemClock.uptimeMillis() < deadline) {
            if (condition()) return
            SystemClock.sleep(100)
        }
        fail("$what did not appear")
    }

    private fun windowListed(token: String): Boolean =
        shell("dumpsys window windows").lines().any { it.trim().startsWith("Window #") && "Window{$token " in it }

    private fun focusedWindowOwner(): String? =
        instrumentation.uiAutomation.windows.singleOrNull { it.isFocused }?.root?.packageName?.toString()

    // Each listed window's package, type, layer, focus and screen bounds, for a refusal's failure message.
    private fun windowSample(): String = instrumentation.uiAutomation.windows.joinToString("; ") {
        val bounds = Rect().also { rect -> it.getBoundsInScreen(rect) }
        "${it.root?.packageName} type=${it.type} layer=${it.layer} focused=${it.isFocused} $bounds"
    }

    private fun keyboardListed(): Boolean =
        instrumentation.uiAutomation.windows.any { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD }

    private fun resolves(owner: String, activity: String): Boolean =
        shell("cmd package resolve-activity --brief -n $owner/$activity").trim().lines().lastOrNull() == "$owner/$activity"

    private fun clearLogs(owner: String) = reset(owner)

    private fun presses(): List<String> = log("presses.log")

    private fun code(reply: JSONObject): String = reply.getJSONObject("error").getString("code")

    // The kind column of a fixture witness log; an unreadable log or a malformed row fails the test.
    private fun log(name: String): List<String> = rows(PlayProtectPrompt.OWNER, name).map { row ->
        assertEquals(row.toString(), 2, row.size)
        row[1]
    }

    // A stand-in window event row after its time: layout, event and window ordinal.
    private fun windowEvents(event: String): List<List<String>> =
        rows(PlayProtectPrompt.OWNER, "windows.log").onEach { assertEquals(it.toString(), 3, it.size) }.filter { it[1] == event }

    // The columns after the time of each row of a fixture witness log.
    private fun rows(owner: String, name: String): List<List<String>> = lines(owner, name).map { it.split(' ').drop(1) }

    // The rows of a fixture witness log; an unreadable log fails the test.
    private fun lines(owner: String, name: String): List<String> {
        val run = asOwner(owner, "cat ${logPath(owner, name)}")
        return run.rows ?: throw AssertionError("$owner $name is unreadable: ${run.output}")
    }

    private fun edge(): List<String> = edgeRows().map { it.second }

    // The app's received gestures, keys, Backs and clicks, without touch-downs and text changes.
    private fun gestures(): List<String> = edge().filter { it != "down" && !it.startsWith("write") }

    // Each app witness row as its uptime and kind.
    private fun edgeRows(): List<Pair<Long, String>> =
        lines(testPackage, PlayProtectEdgeFixtureActivity.LOG).map { it.substringBefore(' ').toLong() to it.substringAfter(' ') }

    private fun writes(field: String): Int = edge().count { it == "write $field" }

    private fun clearEdge() = reset(testPackage)

    // A reset that did not leave every log an existing empty file fails the test, so no earlier row can satisfy a
    // later count. It first restores the owner's access, which the unreadable-log probe removes.
    private fun reset(owner: String) {
        val script = witnessLogs.getValue(owner).joinToString(" && ") {
            val path = logPath(owner, it)
            "{ [ ! -e $path ] || chmod 600 $path; } && : > $path && [ -f $path ] && [ ! -s $path ]"
        }
        val run = asOwner(owner, "mkdir -p files && $script")
        assertNotNull(run.output, run.rows)
    }

    // The synthetic witness logs of the two stand-in owners and the edge fixture; no other file is read or reset.
    private val witnessLogs: Map<String, List<String>> = mapOf(
        PlayProtectPrompt.OWNER to PROMPT_LOGS,
        OTHER_OWNER to PROMPT_LOGS,
        testPackage to listOf(PlayProtectEdgeFixtureActivity.LOG),
    )

    private fun logPath(owner: String, name: String): String {
        assertTrue("$owner $name is not a witness log", name in witnessLogs.getValue(owner))
        return "files/$name"
    }

    // A script's stdout and, only when it ended on its success trailer, the non-blank lines before it.
    private class OwnerRun(val output: String, val rows: List<String>?)

    // A fixed script run by a fixture owner's shell. Android 11's UiAutomation splits a command on spaces without
    // shell quoting, so the script goes in on stdin, and only its fresh success trailer as the exact last stdout line
    // counts as success. Before API 31 executeShellCommandRw is a TestApi, which instrumentation may call unless
    // launched without it.
    private fun asOwner(owner: String, script: String): OwnerRun {
        assertTrue("$owner owns no witness log", owner in witnessLogs)
        val end = "$LOG_END-${UUID.randomUUID()}"
        val (stdout, stdin) = instrumentation.uiAutomation.executeShellCommandRw("run-as $owner sh")
        val output = ParcelFileDescriptor.AutoCloseInputStream(stdout).bufferedReader().use { reader ->
            ParcelFileDescriptor.AutoCloseOutputStream(stdin).use {
                it.write("exec 2>&1\n$script && echo && echo $end\n".toByteArray())
            }
            reader.readText()
        }
        val lines = output.removeSuffix("\n").lines()
        val rows = if (lines.lastOrNull() == end) lines.dropLast(1).map { it.trim() }.filter { it.isNotEmpty() } else null
        return OwnerRun(output, rows)
    }

    // A known row reads back, a reset empties every log, and a missing or unreadable log fails the read, never reads empty.
    private fun proveCarrier(owner: String) {
        val logs = witnessLogs.getValue(owner)
        reset(owner)
        for (name in logs) {
            assertNotNull(asOwner(owner, "echo 1 carrier-probe >> ${logPath(owner, name)}").rows)
            assertEquals(listOf("1 carrier-probe"), lines(owner, name))
        }
        reset(owner)
        logs.forEach { assertEquals("$owner $it", emptyList<String>(), lines(owner, it)) }
        for (name in logs) {
            val path = logPath(owner, name)
            assertNotNull(asOwner(owner, "rm $path").rows)
            assertThrows("$owner missing $name", AssertionError::class.java) { lines(owner, name) }
            reset(owner)
            assertNotNull(asOwner(owner, "chmod 000 $path").rows)
            assertThrows("$owner unreadable $name", AssertionError::class.java) { lines(owner, name) }
            reset(owner)
            assertEquals(emptyList<String>(), lines(owner, name))
        }
    }

    private fun shell(command: String): String {
        val descriptor = instrumentation.uiAutomation.executeShellCommand(command)
        return ParcelFileDescriptor.AutoCloseInputStream(descriptor)
            .bufferedReader()
            .use { it.readText() }
    }

    companion object {
        private val sharedDispatcher by lazy { CommandDispatcher(InstrumentationRegistry.getInstrumentation()) }

        const val STAND_IN_ACTIVITY = "dev.qaren.fixture.PlayProtectDialogsActivity"
        const val REVIEW_ACTIVITY = "dev.qaren.fixture.ReviewActivity"
        const val REVIEW = "ReviewActivity"
        const val OTHER_OWNER = "dev.qaren.fixture.playprotect"
        const val WRONG_APP = "dev.qaren.fixture.wrongapp"
        const val LOG_END = "qaren-log-end"
        val PROMPT_LOGS = listOf("presses.log", "input.log", "windows.log", "reception.log")
        const val TAG = "PlayProtectDeclineTest"

        // Long enough that a latch's bounded window change never spends the decline's own deadline.
        const val LATCH_BUDGET_MS = 20_000
    }
}
