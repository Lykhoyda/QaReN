/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.LargeTest
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.BySelector
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

@LargeTest
@RunWith(AndroidJUnit4::class)
class QaHierarchyInstrumentedTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val testPackage: String = instrumentation.context.packageName
    private val dispatcher get() = sharedDispatcher

    @Before
    fun launchFixture() {
        checkNotNull(dispatcher) // before the fixture launches, so the window list is enabled
        val intent = Intent()
            .setClassName(testPackage, QaHierarchyFixtureActivity::class.java.name)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        instrumentation.targetContext.startActivity(intent)
        assertTrue(
            UiDevice.getInstance(instrumentation).wait(
                Until.hasObject(By.desc(QaHierarchyFixtureActivity.COVER_IDENTIFIER)),
                10_000,
            ),
        )
        awaitFixtureWindow()
    }

    // A fill leaves the keyboard up; relaunching over it can leave the window list without the fixture.
    @After
    fun leaveFixture() {
        UiDevice.getInstance(instrumentation).pressHome()
        awaitState("fixture and keyboard to leave the screen") { !fixtureWindowListed() && !keyboardWindowListed() }
    }

    private fun fixtureWindowListed(): Boolean = ForegroundGate.hasForegroundWindow(
        instrumentation.uiAutomation.windows.map {
            ForegroundGate.WindowSignature(it.type, it.root?.packageName?.toString())
        },
        testPackage,
        AccessibilityWindowInfo.TYPE_APPLICATION,
    )

    @Test
    fun anOccludedExactPressRefusesWithTheOcclusionPrefixAndNoMutation() {
        val covered = node(qaSnapshot(), QaHierarchyFixtureActivity.COVERED_IDENTIFIER)
        try {
            dispatcher.dispatch(press(QaHierarchyFixtureActivity.COVERED_IDENTIFIER, covered))
            fail("a covered exact press must refuse")
        } catch (refusal: FocusTargetOccludedException) {
            assertTrue(refusal.message!!, refusal.message!!.startsWith("FOCUS_TARGET_OCCLUDED:"))
            assertEquals(MutationDisposition.NONE, refusal.mutation)
            // The fixture's cover has no resource id, so only its frame names it.
            val drawnAbove = node(qaSnapshot(), QaHierarchyFixtureActivity.COVER_IDENTIFIER).getJSONObject("rect")
            assertEquals(drawnAbove.toString(), refusal.cover.toString())
        }

        val clear = node(qaSnapshot(), QaHierarchyFixtureActivity.CLEAR_IDENTIFIER)
        val tapped = dispatcher.dispatch(press(QaHierarchyFixtureActivity.CLEAR_IDENTIFIER, clear))
        assertTrue(tapped.toString(), tapped.getJSONObject("data").getBoolean("tapped"))
    }

    // The plain sheet takes no click and Android reports it below the raised tab it is painted over.
    @Test
    @SdkSuppress(minSdkVersion = Build.VERSION_CODES.Q)
    fun aTabUnderAPlainSheetPaintedOverItRefusesNamingTheSheet() {
        launchPaintOrderFixture()
        val covered = node(qaSnapshot(), QaHierarchyFixtureActivity.SHEET_TAB_IDENTIFIER)
        try {
            dispatcher.dispatch(picturing(press(QaHierarchyFixtureActivity.SHEET_TAB_IDENTIFIER, covered)))
            fail("a tab a sheet is painted over must refuse")
        } catch (refusal: FocusTargetOccludedException) {
            assertEquals(MutationDisposition.NONE, refusal.mutation)
            val sheet = node(qaSnapshot(), QaHierarchyFixtureActivity.PLAIN_SHEET_IDENTIFIER).getJSONObject("rect")
            assertEquals(sheet.toString(), refusal.cover.toString())
        }
    }

    // Draw order names the tab above the picture, but the sheet hides both.
    @Test
    @SdkSuppress(minSdkVersion = Build.VERSION_CODES.Q)
    fun aPictureUnderAHiddenTabAndItsSheetRefusesNamingTheSheet() {
        launchPaintOrderFixture()
        val picture = QaHierarchyFixtureActivity.SHEET_PICTURE_IDENTIFIER
        val covered = node(qaSnapshot(), picture)
        try {
            dispatcher.dispatch(picturing(press(picture, covered, ImageView::class.java.name)))
            fail("a picture a sheet is painted over must refuse")
        } catch (refusal: FocusTargetOccludedException) {
            assertEquals(MutationDisposition.NONE, refusal.mutation)
            val sheet = node(qaSnapshot(), QaHierarchyFixtureActivity.PLAIN_SHEET_IDENTIFIER).getJSONObject("rect")
            assertEquals(sheet.toString(), refusal.cover.toString())
        }
    }

    @Test
    fun aTabThatShowsThroughALayerTakesItsTap() {
        launchPaintOrderFixture()
        val open = node(qaSnapshot(), QaHierarchyFixtureActivity.LAYER_TAB_IDENTIFIER)
        val tapped = dispatcher.dispatch(picturing(press(QaHierarchyFixtureActivity.LAYER_TAB_IDENTIFIER, open)))
        assertTrue(tapped.toString(), tapped.getJSONObject("data").getBoolean("tapped"))
    }

    @Test
    @SdkSuppress(minSdkVersion = Build.VERSION_CODES.Q)
    fun aSheetsOwnButtonOverAHiddenTabTakesItsTap() {
        launchPaintOrderFixture()
        val button = node(qaSnapshot(), QaHierarchyFixtureActivity.SHEET_BUTTON_IDENTIFIER)
        val tapped = dispatcher.dispatch(picturing(press(QaHierarchyFixtureActivity.SHEET_BUTTON_IDENTIFIER, button)))
        assertTrue(tapped.toString(), tapped.getJSONObject("data").getBoolean("tapped"))
    }

    // What a run that withholds screenshots gives up: the hidden tab takes its Tap, and a sheet's own button
    // over a raised tab is refused, because only a picture proves which of the two is on screen.
    @Test
    @SdkSuppress(minSdkVersion = Build.VERSION_CODES.Q)
    fun aTapWithoutLeaveForAScreenshotTakesNoneAndMissesThePlainSheet() {
        launchPaintOrderFixture()
        val covered = node(qaSnapshot(), QaHierarchyFixtureActivity.SHEET_TAB_IDENTIFIER)
        val button = node(qaSnapshot(), QaHierarchyFixtureActivity.SHEET_BUTTON_IDENTIFIER)
        val hidden = press(QaHierarchyFixtureActivity.SHEET_TAB_IDENTIFIER, covered)
        val pictures = countingPictures {
            val tapped = dispatcher.dispatch(hidden)
            assertTrue(tapped.toString(), tapped.getJSONObject("data").getBoolean("tapped"))
            assertRefusedAsCovered(press(QaHierarchyFixtureActivity.SHEET_BUTTON_IDENTIFIER, button))
        }
        assertEquals(0, pictures)
        assertTrue(countingPictures { assertRefusedAsCovered(picturing(hidden)) } > 0)
    }

    @Test
    @SdkSuppress(minSdkVersion = Build.VERSION_CODES.Q)
    fun aFillWithoutLeaveForAScreenshotTakesNoneAndMissesThePlainSheet() {
        launchPaintOrderFixture()
        val field = QaHierarchyFixtureActivity.SHEET_INPUT_IDENTIFIER
        val covered = node(qaSnapshot(), field)
        val seen = countingPictures {
            assertRefusedAsCovered(picturing(fill(field, covered, "after", "op-pictured-fill")))
        }
        assertTrue(seen > 0)
        val pictures = countingPictures {
            val typed = dispatcher.dispatch(fill(field, covered, "after", "op-unpictured-fill")).getJSONObject("data")
            assertEquals(typed.toString(), "performed", typed.getString("focusTap"))
        }
        assertEquals(0, pictures)
    }

    private fun assertRefusedAsCovered(command: JSONObject) {
        try {
            dispatcher.dispatch(command)
            fail("a covered control must refuse")
        } catch (refusal: FocusTargetOccludedException) {
            assertEquals(MutationDisposition.NONE, refusal.mutation)
        }
    }

    private fun countingPictures(block: () -> Unit): Int {
        val take = dispatcher.takeCoverScreenshot
        var pictures = 0
        dispatcher.takeCoverScreenshot = {
            pictures += 1
            take()
        }
        try {
            block()
        } finally {
            dispatcher.takeCoverScreenshot = take
        }
        return pictures
    }

    // What the runner leaves out of its answers where Android lists no window for the bar.
    @Test
    fun theStatusBarsPlaceIsTheFrameOfItsListedWindow() =
        assertEquals(qaSnapshot().getInt("statusBarBottom"), dispatcher.statusBarPlace())

    @Test
    @SdkSuppress(minSdkVersion = Build.VERSION_CODES.R)
    fun anAppThatHidesTheStatusBarHasNoPlaceForIt() {
        launchPaintOrderFixture(QaHierarchyFixtureActivity.FULL_SCREEN)
        awaitState("the status bar to leave the window list") { !qaSnapshot().has("statusBarBottom") }
        assertEquals(0, dispatcher.statusBarPlace())
    }

    // "Under the sheet" shares its place with a picture, which could have painted what is there. Android's button style
    // paints and lists a button's text in capitals.
    @Test
    @SdkSuppress(minSdkVersion = Build.VERSION_CODES.Q)
    fun aReadThatAsksTellsTheWordsUnderASheetFromThoseOnScreen() {
        launchPaintOrderFixture()
        assertEquals(
            mapOf(
                "Under the button" to false,
                QaHierarchyFixtureActivity.COVERED_INPUT_TEXT to false,
                "Spring campaign" to true,
                "SEE THE OFFER" to true,
                "UNDER THE LAYER" to true,
            ),
            painted(paintSnapshot()),
        )
    }

    // A raised tab has a description beside its text. The picture has a description only, and an input holds a value.
    @Test
    fun aReadTellsTextThatIsPaintedFromAccessibilityLabelsAndValues() {
        launchPaintOrderFixture()
        val read = snapshotNodes(qaSnapshot())
        val own = read.filter { it.optBoolean("ownText") }.map { it.getString("label") }.toSet()
        assertEquals(setOf("UNDER THE SHEET", "Under the button", "Spring campaign", "SEE THE OFFER", "UNDER THE LAYER"), own)
    }

    // A window marked secure is black in the picture: none of its words is there, and none of them is hidden.
    @Test
    fun theWordsOfASecureWindowHaveNoAnswer() {
        launchPaintOrderFixture(QaHierarchyFixtureActivity.SECURE)
        assertEquals(emptyMap<String, Boolean>(), painted(paintSnapshot()))
    }

    @Test
    fun aReadThatDoesNotAskOrShowsAPasswordFieldTakesNoPicture() {
        launchPaintOrderFixture()
        assertEquals(0, countingPictures { assertEquals(emptyMap<String, Boolean>(), painted(qaSnapshot())) })
        assertEquals(1, countingPictures { paintSnapshot() })
        launchPaintOrderFixture(QaHierarchyFixtureActivity.PASSWORD)
        val pictures = countingPictures {
            val read = paintSnapshot()
            assertTrue(node(read, QaHierarchyFixtureActivity.SHEET_INPUT_IDENTIFIER).getBoolean("secure"))
            assertEquals(emptyMap<String, Boolean>(), painted(read))
        }
        assertEquals(0, pictures)
    }

    // The picture is blank where the rows were. Android announces no move here, as it need not in an app.
    @Test
    fun wordsThatMoveBeforeThePictureAreNotReportedMissing() {
        val visit = CounterVisit()
        val take = dispatcher.takeCoverScreenshot
        dispatcher.takeCoverScreenshot = {
            visit.exchange(QaHierarchyFixtureActivity.COUNTER_MOVE_ROWS, 0)
            take()?.let { Bitmap.createBitmap(it.width, it.height, Bitmap.Config.ARGB_8888) }?.apply { eraseColor(Color.WHITE) }
        }
        val read = try {
            paintSnapshot()
        } finally {
            dispatcher.takeCoverScreenshot = take
        }
        assertEquals(emptyMap<String, Boolean>(), painted(read))
        assertEquals("moved", read.getString("paintMissed"))
    }

    private fun paintSnapshot(): JSONObject =
        dispatcher.dispatch(snapshotCommand(presence = false).put("textPaint", true)).getJSONObject("data")

    private fun painted(snapshot: JSONObject): Map<String, Boolean> =
        snapshotNodes(snapshot).filter { it.has("textPainted") }
            .associate { it.getString("label") to it.getBoolean("textPainted") }

    private fun launchPaintOrderFixture(option: String? = null) =
        launchFixture(QaHierarchyFixtureActivity.PAINT_ORDER, By.desc(QaHierarchyFixtureActivity.LAYER_TAB_IDENTIFIER), option)

    private fun launchFixture(mode: String, shown: BySelector, option: String? = null) {
        val intent = Intent()
            .setClassName(testPackage, QaHierarchyFixtureActivity::class.java.name)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
            .putExtra(mode, true)
            .apply { option?.let { putExtra(it, true) } }
        instrumentation.targetContext.startActivity(intent)
        assertTrue(UiDevice.getInstance(instrumentation).wait(Until.hasObject(shown), 10_000))
        awaitFixtureWindow()
    }

    // A list whose words are all links could not be read as text: Android gave the core only a plain view's label.
    @Test
    fun onlyWordsAPersonReadsInAPlainViewAreItsOwnText() {
        launchFixture(QaHierarchyFixtureActivity.OWN_TEXT, By.desc(QaHierarchyFixtureActivity.OWN_TEXT_NAME))
        val plain = snapshotNodes(qaSnapshot()).filter { it.getString("type") == "android.view.View" }
        assertEquals(
            mapOf(
                QaHierarchyFixtureActivity.OWN_TEXT_WORDS to true,
                QaHierarchyFixtureActivity.OWN_TEXT_NAME to false,
                QaHierarchyFixtureActivity.OWN_TEXT_VALUE to false,
                QaHierarchyFixtureActivity.OWN_TEXT_HINT to false,
                QaHierarchyFixtureActivity.OWN_TEXT_TURNED_OFF to false,
            ),
            plain.filter { it.getString("label").isNotEmpty() }
                .associate { it.getString("label") to it.optBoolean("ownText") },
        )
        assertEquals(
            setOf(QaHierarchyFixtureActivity.OWN_TEXT_VALUE, QaHierarchyFixtureActivity.OWN_TEXT_HINT),
            plain.filter { it.optBoolean("frameOnlyText") }.map { it.getString("label") }.toSet(),
        )
    }

    @Test
    fun aCoveredFillRefusesBeforeItsFocusTapAndLeavesTheInputUnchanged() {
        val covered = node(qaSnapshot(), QaHierarchyFixtureActivity.COVERED_INPUT_IDENTIFIER)
        try {
            dispatcher.dispatch(
                fill(QaHierarchyFixtureActivity.COVERED_INPUT_IDENTIFIER, covered, "after", "op-covered-fill"),
            )
            fail("a fill whose focus tap point is covered must refuse")
        } catch (refusal: FocusTargetOccludedException) {
            assertTrue(refusal.message!!, refusal.message!!.startsWith("FOCUS_TARGET_OCCLUDED:"))
            assertEquals(MutationDisposition.NONE, refusal.mutation)
        }
        assertEquals(
            QaHierarchyFixtureActivity.COVERED_INPUT_TEXT,
            inputText(QaHierarchyFixtureActivity.COVERED_INPUT_IDENTIFIER),
        )
    }

    @Test
    fun anUncoveredFillTapsItsFocusPointAndTypes() {
        val open = node(qaSnapshot(), QaHierarchyFixtureActivity.OPEN_INPUT_IDENTIFIER)
        val typed = dispatcher.dispatch(
            fill(QaHierarchyFixtureActivity.OPEN_INPUT_IDENTIFIER, open, "after", "op-open-fill"),
        ).getJSONObject("data")
        assertEquals(typed.toString(), "performed", typed.getString("focusTap"))
        assertEquals("after", inputText(QaHierarchyFixtureActivity.OPEN_INPUT_IDENTIFIER))
    }

    // The keyboard a tap opens is that tap's visible effect: the read after the tap must see it.
    @Test
    fun anExactTapThatOpensTheKeyboardReturnsOnceTheKeyboardIsShown() {
        // Cold IME startup can exceed the tap budget. Start it outside the measurement,
        // then use a fresh, unfocused input so only the exact tap can reopen it.
        val field = QaHierarchyFixtureActivity.KEYBOARD_INPUT_IDENTIFIER
        startKeyboard(field)
        leaveFixture()
        launchFixture()
        val before = qaSnapshot()
        assertFalse(before.getBoolean("keyboardVisible"))
        val input = node(before, field)
        assertFalse(input.optBoolean("focused"))
        val tapped = dispatcher.dispatch(
            press(field, input, EditText::class.java.name)
                .put("keyboardWaitMs", CORE_SETTLE_BUDGET_MS),
        )
        val data = tapped.getJSONObject("data")
        assertTrue(tapped.toString(), data.getBoolean("tapped"))
        assertTrue(tapped.toString(), data.getBoolean("keyboardShown"))
        // Read the window list directly: a QA read waits for accessibility idle first, which can hide the race.
        assertTrue("the keyboard must be listed when the tap returns", keyboardWindowListed())
        assertTrue(qaSnapshot().getBoolean("keyboardVisible"))
    }

    // A field that opens no keyboard spends the caller's bound and says so; without a bound the tap does not wait.
    @Test
    fun anExactTapThatOpensNoKeyboardReportsItNotShownAtTheCallersBound() {
        val input = node(qaSnapshot(), QaHierarchyFixtureActivity.OPEN_INPUT_IDENTIFIER)
        val bound = 1_500L
        val start = SystemClock.uptimeMillis()
        val bounded = dispatcher.dispatch(
            press(QaHierarchyFixtureActivity.OPEN_INPUT_IDENTIFIER, input, EditText::class.java.name)
                .put("keyboardWaitMs", bound),
        ).getJSONObject("data")
        assertTrue(SystemClock.uptimeMillis() - start >= bound)
        assertTrue(bounded.toString(), bounded.getBoolean("tapped"))
        assertFalse(bounded.toString(), bounded.getBoolean("keyboardShown"))
        val unbounded = dispatcher.dispatch(
            press(QaHierarchyFixtureActivity.OPEN_INPUT_IDENTIFIER, input, EditText::class.java.name),
        ).getJSONObject("data")
        assertTrue(unbounded.toString(), unbounded.getBoolean("tapped"))
        assertFalse(unbounded.toString(), unbounded.has("keyboardShown"))
    }

    // A synthesized touch can be lost during cold startup without requesting the IME.
    private fun startKeyboard(field: String) {
        val root = checkNotNull(instrumentation.uiAutomation.rootInActiveWindow)
        val matches = try {
            root.findAccessibilityNodeInfosByText(field)
        } finally {
            root.release()
        }
        try {
            val editor = matches.single { it.contentDescription == field }
            assertTrue("fixture must accept the keyboard click", editor.performAction(AccessibilityNodeInfo.ACTION_CLICK))
        } finally {
            matches.forEach { it.release() }
        }
        awaitState("the soft keyboard to start", ::keyboardWindowListed)
    }

    private fun keyboardWindowListed(): Boolean = instrumentation.uiAutomation.windows.any {
        it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD &&
            !Rect().also(it::getBoundsInScreen).isEmpty
    }

    @Test
    fun aSamePackageNativeAlertMarksItsOwnWindowAndNeverBecomesASystemDialog() {
        val device = UiDevice.getInstance(instrumentation)
        assertFalse(qaSnapshot().has("appAlertWindowIndex"))
        device.findObject(By.desc(QaHierarchyFixtureActivity.CLEAR_IDENTIFIER)).longClick()
        val decline = device.wait(Until.findObject(By.res("android:id/button2")), 5_000)
        val shown = checkNotNull(decline).text
        assertTrue(shown, shown.equals(QaHierarchyFixtureActivity.NATIVE_ALERT_DECLINE, ignoreCase = true))
        val keep = By.text(shown)
        var data = qaSnapshot()
        val deadline = SystemClock.uptimeMillis() + 5_000
        while (!data.has("appAlertWindowIndex") && SystemClock.uptimeMillis() < deadline) {
            SystemClock.sleep(100)
            data = qaSnapshot()
        }
        val nodes = data.getJSONArray("nodes")
        assertEquals("Application", nodes.getJSONObject(0).getString("type"))
        assertEquals("Window", nodes.getJSONObject(data.getInt("appAlertWindowIndex")).getString("type"))
        try {
            dispatcher.dispatch(
                JSONObject().put("command", "systemAlertTap").put("appBundleId", testPackage)
                    .put("labels", JSONArray(listOf(shown))),
            )
            fail("a same-package alert must not be handled by the system dialog command")
        } catch (refusal: TypedRunnerException) {
            assertTrue(refusal.message!!.startsWith("NO_SYSTEM_DIALOG:"))
        }
        assertTrue(device.hasObject(keep))
        device.findObject(keep).click()
        assertTrue(device.wait(Until.hasObject(By.desc(QaHierarchyFixtureActivity.CLEAR_IDENTIFIER)), 5_000))
        assertFalse(qaSnapshot().has("appAlertWindowIndex"))
    }

    @Test
    fun aQaSnapshotHasConsistentAncestryAndANewGeneration() {
        val first = qaSnapshot()
        val second = qaSnapshot()
        assertEquals(first.getInt("snapshotGeneration") + 1, second.getInt("snapshotGeneration"))
        assertFalse(first.getBoolean("truncated"))
        assertEquals(0, first.getInt("normalizationDroppedNodes"))
        assertFalse(first.getBoolean("keyboardVisible"))
        assertEquals(
            instrumentation.targetContext.resources.displayMetrics.density.toDouble(),
            first.getDouble("pointScale"),
            0.0,
        )

        val nodes = first.getJSONArray("nodes")
        val root = nodes.getJSONObject(0)
        assertEquals("Application", root.getString("type"))
        assertEquals(0, root.getInt("depth"))
        assertFalse(root.has("parentIndex"))
        for (i in 1 until nodes.length()) {
            val n = nodes.getJSONObject(i)
            assertEquals(i, n.getInt("index"))
            val parent = n.getInt("parentIndex")
            assertTrue(n.toString(), parent < i)
            assertEquals(n.toString(), nodes.getJSONObject(parent).getInt("depth") + 1, n.getInt("depth"))
            assertTrue(n.has("visibleToUser") && n.has("selected"))
            assertTrue(n.toString(), !n.has("heading") || n.getBoolean("heading"))
        }
        val covered = node(first, QaHierarchyFixtureActivity.COVERED_IDENTIFIER)
        val ancestors = generateSequence(covered.getInt("parentIndex")) { p ->
            nodes.getJSONObject(p).optInt("parentIndex", -1).takeIf { it >= 0 }
        }.map { nodes.getJSONObject(it).getString("type") }.toList()
        assertTrue(ancestors.toString(), "android.widget.LinearLayout" in ancestors)
        assertTrue(ancestors.toString(), "Window" in ancestors)
        assertEquals("Application", ancestors.last())
    }

    @Test
    fun aPresenceCaptureObservesTheClearButtonAndExplainsTheCoveredAndScrolledOutOnes() {
        val data = dispatcher.dispatch(
            JSONObject()
                .put("command", "snapshot")
                .put("appBundleId", testPackage)
                .put("qaReadOnly", true)
                .put("platformPresence", true)
                .put("presenceBudgetMs", 20_000),
        ).getJSONObject("data")
        val capture = data.getJSONObject("presenceCapture")
        assertTrue(capture.toString(), capture.getBoolean("complete"))
        assertEquals("android-a11y-live", capture.getString("source"))
        assertEquals("app-windows", capture.getString("enumeration"))
        assertEquals(data.getInt("snapshotGeneration"), capture.getInt("generation"))
        assertEquals(20_000, capture.getInt("appliedBudgetMs"))
        assertEquals(
            instrumentation.targetContext.resources.displayMetrics.density.toDouble(),
            capture.getDouble("pointScale"),
            0.0,
        )
        assertTrue(capture.getLong("endedUptimeMs") - capture.getLong("startedUptimeMs") < 20_000)

        val clear = node(data, QaHierarchyFixtureActivity.CLEAR_IDENTIFIER).getJSONObject("presence")
        assertEquals(clear.toString(), "observed", clear.getString("status"))
        assertEquals(capture.getString("captureId"), clear.getString("captureId"))
        assertEquals(data.getInt("snapshotGeneration"), clear.getInt("generation"))
        val covered = node(data, QaHierarchyFixtureActivity.COVERED_IDENTIFIER).getJSONObject("presence")
        assertEquals(covered.toString(), "not-hittable", covered.getString("unknownReason"))
        val scrolled = node(data, QaHierarchyFixtureActivity.SCROLLED_OUT_IDENTIFIER).getJSONObject("presence")
        assertEquals(scrolled.toString(), "clipped", scrolled.getString("unknownReason"))
        val nodes = data.getJSONArray("nodes")
        for (i in 0 until nodes.length()) assertEquals(i, nodes.getJSONObject(i).getJSONObject("presence").getInt("nodeIndex"))
    }

    @Test
    fun aDeviceToolSnapshotKeepsTheWindowDumpShape() {
        val data = dispatcher.dispatch(
            JSONObject().put("command", "snapshot").put("appBundleId", testPackage),
        ).getJSONObject("data")
        assertFalse(data.has("snapshotGeneration"))
        assertFalse(data.has("keyboardVisible"))
        val nodes = data.getJSONArray("nodes")
        assertTrue(nodes.length() > 0)
        assertFalse(nodes.getJSONObject(0).getString("type") == "Application")
        for (i in 0 until nodes.length()) {
            val n = nodes.getJSONObject(i)
            assertFalse(n.toString(), n.has("depth") || n.has("parentIndex") || n.has("visibleToUser"))
        }
    }

    @Test
    fun ordinarySnapshotReadsChangedCounterOnItsOriginalLeaf() {
        for (presence in listOf(false, true)) {
            val visit = CounterVisit()
            withCounter { zero, parent, slot ->
                val prior = qaSnapshot()
                assertEquals(QaHierarchyFixtureActivity.COUNTER_ZERO, node(prior, counterId).getString("label"))
                visit.exchange(QaHierarchyFixtureActivity.COUNTER_COMMIT, 1)
                offerSavedChild(zero, parent, slot) {
                    val first = qaSnapshot(presence)
                    assertFreshCounter(first)
                    if (presence) {
                        assertTrue(first.getJSONObject("presenceCapture").getBoolean("complete"))
                        assertEquals("observed", node(first, counterId).getJSONObject("presence").getString("status"))
                    }
                }
            }
        }
        val visit = CounterVisit()
        withCounter { zero, parent, slot ->
            visit.exchange(QaHierarchyFixtureActivity.COUNTER_COMMIT, 1)
            val baseline = qaSnapshot()
            assertFreshCounter(baseline)
            offerSavedChild(zero, parent, slot) {
                val data = provenance(baseline, node(baseline, counterId).getInt("index"))
                assertEquals("available", provenanceOutcome(data))
                assertEquals("direct", data.getJSONArray("labelProvenance").getJSONObject(0).getString("labelSource"))
            }
        }
    }

    @Test
    fun aQaSnapshotReadsAnIdentifierChangedWithoutAnAccessibilityEvent() {
        fun rows(presence: Boolean) = snapshotNodes(qaSnapshot(presence))
            .count { it.getString("identifier") == QaHierarchyFixtureActivity.COUNTER_ROW_ID }
        for (presence in listOf(false, true)) {
            val visit = CounterVisit()
            assertEquals(0, rows(presence))
            visit.exchange(QaHierarchyFixtureActivity.COUNTER_TOGGLE_ROW_ID, 0)
            assertEquals("the added identifier, presence=$presence", 1, rows(presence))
            visit.exchange(QaHierarchyFixtureActivity.COUNTER_TOGGLE_ROW_ID, 0)
            assertEquals("the removed identifier, presence=$presence", 0, rows(presence))
        }
    }

    @Test
    fun removedCounterCannotSupplyEitherLiteralOrBindItsTwin() {
        val visit = CounterVisit()
        withCounter { zero, parent, slot ->
            visit.exchange(QaHierarchyFixtureActivity.COUNTER_REPLACE, 0)
            awaitTwin(zero)
            offerSavedChild(zero, parent, slot) {
                val first = qaSnapshot(presence = true)
                assertEquals(1, first.getInt("normalizationDroppedNodes"))
                assertFalse(first.has("appAlertWindowIndex"))
                assertTrue(snapshotNodes(first).none {
                    it.getString("identifier") == counterId ||
                        it.getString("label") in setOf(QaHierarchyFixtureActivity.COUNTER_ZERO, QaHierarchyFixtureActivity.COUNTER_ONE)
                })
                assertEquals("unknown", node(first, siblingId).getJSONObject("presence").getString("status"))
                assertPresenceFailure(first, "initial-eligibility", "ineligible")
                assertEquals("baseline-unavailable", provenanceOutcome(provenance(first, 0)))
            }
        }
    }

    @Test
    fun aSampledLeafChangeWithholdsTheFirstTreeOnlyWhenALaterReadConfirmsIt() {
        data class Case(val stage: String, val command: Int, val count: Int, val reason: String, val withheld: Boolean)
        val cases = listOf(
            Case("observation", QaHierarchyFixtureActivity.COUNTER_COMMIT, 1, "read-unavailable", withheld = true),
            Case("observation", QaHierarchyFixtureActivity.COUNTER_REPLACE, 0, "read-unavailable", withheld = false),
            Case("final-eligibility", QaHierarchyFixtureActivity.COUNTER_CLOSE, 0, "ineligible", withheld = true),
            Case("revalidation", QaHierarchyFixtureActivity.COUNTER_REPLACE, 0, "enumeration-changed", withheld = true),
        )
        for ((stage, command, count, reason, withheld) in cases) {
            val visit = CounterVisit()
            withCounter { original, _, _ ->
                val size = snapshotNodes(qaSnapshot()).size
                var changed = false
                dispatcher.beforeQaReadStage = { current ->
                    if (current == stage) {
                        changed = true
                        visit.exchange(command, count)
                        if (command == QaHierarchyFixtureActivity.COUNTER_CLOSE) {
                            assertTrue(UiDevice.getInstance(instrumentation).wait(Until.gone(By.res(counterResource)), 5_000))
                            val deadline = SystemClock.uptimeMillis() + 5_000
                            while (fixtureWindowListed() && SystemClock.uptimeMillis() < deadline) SystemClock.sleep(50)
                            assertFalse(fixtureWindowListed())
                        } else if (command == QaHierarchyFixtureActivity.COUNTER_REPLACE) {
                            awaitTwin(original)
                        }
                    }
                }
                val data = try {
                    qaSnapshot(presence = true)
                } finally {
                    dispatcher.beforeQaReadStage = null
                }
                assertTrue("fixture transition ran at $stage", changed)
                assertTrue(size > 0)
                assertEquals(0, data.getInt("normalizationDroppedNodes"))
                assertFalse(data.getBoolean("truncated"))
                assertFalse(data.has("appAlertWindowIndex"))
                assertFalse(data.has("keyboardVisible"))
                assertTrue(data.getBoolean("requiresFreshGeneration"))
                if (withheld) {
                    assertTrue("$stage withholds", snapshotNodes(data).isEmpty())
                } else {
                    assertEquals(size, snapshotNodes(data).size)
                    assertEquals(QaHierarchyFixtureActivity.COUNTER_ZERO, node(data, counterId).getString("label"))
                }
                assertPresenceFailure(data, stage, reason)
                // Closing the window also fails the command's foreground guard.
                if (command != QaHierarchyFixtureActivity.COUNTER_CLOSE) {
                    assertEquals("baseline-unavailable", provenanceOutcome(provenance(data, 0)))
                }
            }
        }
    }

    @Test
    fun anUncertifiedRevalidationKeepsTheFirstTreeButAsksForAFreshGeneration() {
        CounterVisit()
        val clock = dispatcher.sampleNanoTime
        var exhausted = false
        var spent = 0L
        dispatcher.beforeQaReadStage = { stage -> if (stage == "revalidation") exhausted = true }
        dispatcher.sampleNanoTime = {
            if (exhausted) spent += QaHierarchy.SampleAllowance.TOTAL_MS * 1_000_000L
            spent
        }
        val data = try {
            qaSnapshot(presence = true)
        } finally {
            dispatcher.beforeQaReadStage = null
            dispatcher.sampleNanoTime = clock
        }
        assertTrue(exhausted)
        assertEquals(QaHierarchyFixtureActivity.COUNTER_ZERO, node(data, counterId).getString("label"))
        assertEquals(0, data.getInt("normalizationDroppedNodes"))
        assertFalse(data.getBoolean("truncated"))
        assertFalse(data.has("appAlertWindowIndex"))
        assertFalse(data.has("keyboardVisible"))
        assertTrue(data.getBoolean("requiresFreshGeneration"))
        assertEquals("unknown", node(data, counterId).getJSONObject("presence").getString("status"))
        assertPresenceFailure(data, "revalidation", "enumeration-changed")
        assertEquals("baseline-unavailable", provenanceOutcome(provenance(data, 0)))
    }

    @Test
    fun aProvenanceIterationCannotBindAReplacementWithTheSameProjection() {
        val visit = CounterVisit()
        withCounter { original, _, _ ->
            val baseline = qaSnapshot()
            val index = node(baseline, counterId).getInt("index")
            var enumerations = 0
            dispatcher.beforeQaReadStage = { stage ->
                if (stage == "provenance-enumeration" && ++enumerations == 2) {
                    visit.exchange(QaHierarchyFixtureActivity.COUNTER_REPLACE, 0)
                    awaitTwin(original)
                }
            }
            val data = try {
                provenance(baseline, index)
            } finally {
                dispatcher.beforeQaReadStage = null
            }
            assertEquals(2, enumerations)
            assertEquals("identity-mismatch", provenanceOutcome(data))
            assertFalse(data.has("labelProvenance"))
        }
    }

    @Test
    fun theLastSampleIsDroppedWhenItsCompletionExhaustsTheSharedAllowance() {
        CounterVisit()
        val getter = dispatcher.childGetter
        val clock = dispatcher.sampleNanoTime
        var samplingLast = false
        var lastSampleReads = 0
        dispatcher.childGetter = { parent, index ->
            getter(parent, index).also { child ->
                if (child?.viewIdResourceName == "$testPackage:id/$siblingId") samplingLast = true
            }
        }
        dispatcher.sampleNanoTime = {
            if (samplingLast && ++lastSampleReads > 1) QaHierarchy.SampleAllowance.TOTAL_MS * 1_000_000L else 0L
        }
        val data = try {
            qaSnapshot()
        } finally {
            dispatcher.childGetter = getter
            dispatcher.sampleNanoTime = clock
        }
        assertEquals(2, lastSampleReads)
        assertEquals(1, data.getInt("normalizationDroppedNodes"))
        assertEquals(QaHierarchyFixtureActivity.COUNTER_ZERO, node(data, counterId).getString("label"))
        assertTrue(snapshotNodes(data).none { it.getString("identifier") == siblingId })
        assertFalse(data.has("appAlertWindowIndex"))
        assertEquals("baseline-unavailable", provenanceOutcome(provenance(data, 0)))
    }

    private val counterId = QaHierarchyFixtureActivity.COUNTER_ID
    private val siblingId = QaHierarchyFixtureActivity.COUNTER_SIBLING_ID
    private val counterResource get() = "$testPackage:id/$counterId"

    private inner class CounterVisit {
        private val token = UUID.randomUUID().toString()
        private val inbox = LinkedBlockingQueue<Message>()
        private val controller: Messenger

        init {
            val replies = Messenger(Handler(Looper.getMainLooper()) { msg ->
                inbox.add(Message.obtain(msg))
            })
            val intent = Intent()
                .setClassName(testPackage, QaHierarchyFixtureActivity::class.java.name)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
                .putExtra(QaHierarchyFixtureActivity.COUNTER_VISIT, token)
                .putExtra(QaHierarchyFixtureActivity.COUNTER_REPLIES, replies)
            instrumentation.targetContext.startActivity(intent)
            val ready = receive(QaHierarchyFixtureActivity.COUNTER_READY)
            try {
                controller = checkNotNull(ready.replyTo)
            } finally {
                ready.recycle()
            }
            assertTrue(UiDevice.getInstance(instrumentation).wait(Until.hasObject(By.res(counterResource)), 5_000))
            awaitFixtureWindow()
        }

        fun exchange(command: Int, expectedCount: Int) {
            val request = Message.obtain(null, command)
            request.data.putString(QaHierarchyFixtureActivity.COUNTER_VISIT, token)
            try {
                controller.send(request)
            } finally {
                request.recycle()
            }
            val reply = receive(command)
            try {
                assertEquals(expectedCount, reply.arg1)
                assertEquals("fixture acknowledged the requested view binding", 1, reply.arg2)
            } finally {
                reply.recycle()
            }
        }

        private fun receive(command: Int): Message {
            val reply = checkNotNull(inbox.poll(5, TimeUnit.SECONDS)) { "fixture acknowledgment timed out" }
            assertEquals(command, reply.what)
            assertEquals(token, reply.data.getString(QaHierarchyFixtureActivity.COUNTER_VISIT))
            return reply
        }
    }

    private fun counterHandles(): List<AccessibilityNodeInfo> {
        val root = instrumentation.uiAutomation.rootInActiveWindow ?: return emptyList()
        return try {
            root.findAccessibilityNodeInfosByViewId(counterResource)
        } finally {
            root.release()
        }
    }

    private fun withCounter(block: (AccessibilityNodeInfo, AccessibilityNodeInfo, Int) -> Unit) {
        val matches = counterHandles()
        try {
            val zero = matches.single()
            assertEquals(QaHierarchyFixtureActivity.COUNTER_ZERO, zero.text?.toString())
            assertTrue(zero.contentDescription.isNullOrBlank())
            val parent = checkNotNull(zero.parent)
            try {
                val slot = (0 until parent.childCount).single { index ->
                    val child = parent.getChild(index)
                    try {
                        child == zero
                    } finally {
                        child?.release()
                    }
                }
                block(zero, parent, slot)
            } finally {
                parent.release()
            }
        } finally {
            matches.forEach { it.release() }
        }
    }

    private fun awaitTwin(original: AccessibilityNodeInfo) {
        val bounds = Rect().also(original::getBoundsInScreen)
        val deadline = SystemClock.uptimeMillis() + 5_000
        do {
            val matches = counterHandles()
            try {
                if (matches.singleOrNull()?.let { twin ->
                    twin != original && twin.text?.toString() == original.text?.toString() && twin.isClickable &&
                        Rect().also(twin::getBoundsInScreen) == bounds
                } == true) return
            } finally {
                matches.forEach { it.release() }
            }
            SystemClock.sleep(50)
        } while (SystemClock.uptimeMillis() < deadline)
        fail("replacement never exposed a distinct source with the same descriptor")
    }

    @Suppress("DEPRECATION")
    private fun offerSavedChild(
        zero: AccessibilityNodeInfo,
        parent: AccessibilityNodeInfo,
        slot: Int,
        block: () -> Unit,
    ) {
        val getter = dispatcher.childGetter
        var served = false
        dispatcher.childGetter = { from, index ->
            if (!served && from == parent && index == slot) {
                assertEquals(QaHierarchyFixtureActivity.COUNTER_ZERO, zero.text?.toString())
                served = true
                AccessibilityNodeInfo.obtain(zero)
            } else {
                getter(from, index)
            }
        }
        try {
            block()
            assertTrue("first dispatch must traverse the saved slot", served)
        } finally {
            dispatcher.childGetter = getter
        }
    }

    private fun assertFreshCounter(data: JSONObject) {
        val counter = node(data, counterId)
        assertEquals(QaHierarchyFixtureActivity.COUNTER_ONE, counter.getString("label"))
        assertEquals("android.widget.TextView", counter.getString("type"))
        assertTrue(counter.getBoolean("visibleToUser"))
        assertFalse(counter.optBoolean("secure"))
        assertEquals(QaHierarchyFixtureActivity.COUNTER_SIBLING, node(data, siblingId).getString("label"))
        assertEquals(0, data.getInt("normalizationDroppedNodes"))
        assertTrue(snapshotNodes(data).none { it.getString("label") == QaHierarchyFixtureActivity.COUNTER_ZERO })
    }

    private fun assertPresenceFailure(data: JSONObject, phase: String, reason: String) {
        val presence = data.getJSONObject("presenceCapture")
        assertFalse(presence.getBoolean("complete"))
        val failure = presence.getJSONObject("diagnostics").getJSONObject("failure")
        assertEquals(phase, failure.getString("phase"))
        assertEquals(reason, failure.getString("reason"))
    }

    private fun provenance(snapshot: JSONObject, index: Int): JSONObject = dispatcher.dispatch(
        snapshotCommand(presence = true)
            .put("snapshotGeneration", snapshot.getInt("snapshotGeneration"))
            .put("labelProvenance", JSONArray(listOf(index))),
    ).getJSONObject("data")

    private fun provenanceOutcome(data: JSONObject): String =
        data.getJSONObject("labelProvenanceDiagnostics").getString("outcome")

    private fun snapshotCommand(presence: Boolean): JSONObject =
        JSONObject()
            .put("command", "snapshot")
            .put("appBundleId", testPackage)
            .put("qaReadOnly", true)
            .apply { if (presence) put("platformPresence", true).put("presenceBudgetMs", 20_000) }

    private fun qaSnapshot(presence: Boolean = false): JSONObject =
        dispatcher.dispatch(snapshotCommand(presence)).getJSONObject("data")

    private fun snapshotNodes(snapshot: JSONObject): List<JSONObject> {
        val nodes = snapshot.getJSONArray("nodes")
        return (0 until nodes.length()).map(nodes::getJSONObject)
    }

    private fun node(snapshot: JSONObject, identifier: String): JSONObject =
        snapshotNodes(snapshot).single { it.getString("identifier") == identifier }

    private fun fill(identifier: String, node: JSONObject, text: String, operationToken: String): JSONObject =
        JSONObject()
            .put("command", "fill")
            .put("appBundleId", testPackage)
            .put("text", text)
            .put("snapshotIdentifier", identifier)
            .put("snapshotElementType", EditText::class.java.name)
            .put("targetBounds", node.getJSONObject("rect"))
            .put("operationToken", operationToken)

    private fun inputText(identifier: String): String? =
        UiDevice.getInstance(instrumentation).findObject(By.desc(identifier))?.text

    // The core sends this only while the run withholds no screenshots.
    private fun picturing(command: JSONObject): JSONObject = command.put("coverScreenshot", true)

    private fun press(identifier: String, node: JSONObject, type: String = Button::class.java.name): JSONObject {
        val rect = node.getJSONObject("rect")
        return JSONObject()
            .put("command", "tap")
            .put("appBundleId", testPackage)
            .put("exactIdentifier", identifier)
            .put("exactType", type)
            .put("x", rect.getInt("x") + rect.getInt("width") / 2)
            .put("y", rect.getInt("y") + rect.getInt("height") / 2)
    }

    companion object {
        // One dispatcher per run, as a runner session keeps one; its init enables the
        // interactive window list that QA reads gate on.
        private val sharedDispatcher by lazy { CommandDispatcher(InstrumentationRegistry.getInstrumentation()) }

        // The core's default post-act settle budget, which it passes as an exact tap's keyboard bound.
        const val CORE_SETTLE_BUDGET_MS = 6_000L
    }
}
