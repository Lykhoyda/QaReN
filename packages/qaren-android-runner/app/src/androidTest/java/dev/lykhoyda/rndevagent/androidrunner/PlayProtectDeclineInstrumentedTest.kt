/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.rndevagent.androidrunner

import android.content.Intent
import android.os.Build
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.LargeTest
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

// PLAY_PROTECT_DECLINE_V1 and the input edge against the debug stand-in prompt. Runs only on an image
// where the stand-in owns com.android.vending; a real Play Store is never touched.
@LargeTest
@RunWith(AndroidJUnit4::class)
class PlayProtectDeclineInstrumentedTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val testPackage: String = instrumentation.context.packageName
    private val dispatcher get() = sharedDispatcher
    private var standIn = false

    @Before
    fun requireStandIn() {
        assumeTrue(STAND_IN_ACTIVITY in shell("dumpsys package ${PlayProtectPrompt.OWNER}"))
        standIn = true
        checkNotNull(dispatcher)
        shell("run-as ${PlayProtectPrompt.OWNER} sh -c 'mkdir -p files && : > files/presses.log && : > files/input.log'")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            instrumentation.uiAutomation.grantRuntimePermission(testPackage, SystemDialogInstrumentedTest.PERMISSION)
        }
        launchApp()
    }

    // Only a proven stand-in is stopped; a skipped run leaves the device alone.
    @After
    fun leave() {
        if (!standIn) return
        shell("am force-stop ${PlayProtectPrompt.OWNER}")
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
    fun i4AnotherWindowTokenIsReportedMovedWithNoPress() {
        showPrompt("three")
        assertEquals(PlayProtectDecline.Result.MOVED, dispatcher.playProtectDecline("0", 4_000) { true })
        assertEquals(emptyList<String>(), presses())
        assertEquals(emptyList<String>(), log("input.log"))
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

    private fun edge(command: JSONObject): JSONObject =
        command.put("appBundleId", testPackage).put("qaFrontEdge", true)

    private fun launchApp() {
        instrumentation.context.startActivity(
            Intent()
                .setClassName(testPackage, SystemDialogFixtureActivity::class.java.name)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
        )
        assertTrue(
            UiDevice.getInstance(instrumentation)
                .wait(Until.hasObject(By.text(SystemDialogFixtureActivity.TITLE)), 10_000),
        )
    }

    private fun appPoint(): Pair<Int, Int> {
        val title = UiDevice.getInstance(instrumentation).findObject(By.text(SystemDialogFixtureActivity.TITLE))
        val bounds = title.visibleBounds
        return bounds.centerX() to bounds.centerY()
    }

    private fun showPrompt(layout: String): String {
        shell("am start -n ${PlayProtectPrompt.OWNER}/$STAND_IN_ACTIVITY --es layout $layout")
        val deadline = SystemClock.uptimeMillis() + 10_000
        while (SystemClock.uptimeMillis() < deadline) {
            val focus = shell("dumpsys window").lines()
                .firstNotNullOfOrNull { PlayProtectPrompt.focus(it) }
            if (focus?.owner == PlayProtectPrompt.OWNER && focus.activity == PlayProtectPrompt.ACTIVITY) {
                return focus.token
            }
            SystemClock.sleep(100)
        }
        fail("the stand-in prompt did not take focus")
        error("unreachable")
    }

    private fun presses(): List<String> = log("presses.log")

    // The kind column of a fixture witness log; an unreadable log or a malformed row fails the test.
    private fun log(name: String): List<String> {
        val output = shell("run-as ${PlayProtectPrompt.OWNER} sh -c 'cat files/$name && echo $LOG_END'").lines()
        assertTrue(output.toString(), output.contains(LOG_END))
        return output.takeWhile { it != LOG_END }.filter { it.isNotBlank() }.map { row ->
            val parts = row.trim().split(' ')
            assertEquals(row, 3, parts.size)
            parts[2]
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
        const val LOG_END = "qaren-log-end"
    }
}
