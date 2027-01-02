/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import dev.lykhoyda.qaren.androidrunner.QaHierarchy.Bounds
import dev.lykhoyda.qaren.androidrunner.QaHierarchy.RawNode
import dev.lykhoyda.qaren.androidrunner.QaHierarchy.RawWindow
import dev.lykhoyda.qaren.androidrunner.QaHierarchy.WindowKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class QaHierarchyTest {
    private val app = "com.example.app"
    private val display = Bounds(0, 0, 1080, 2400)
    private val full = Bounds(0, 0, 1080, 2400)

    @Test fun rootsComeFirstAndAncestryFollowsNesting() {
        val tree = node("A", children = listOf(node("B", children = listOf(node("C"))), node("D")))
        val out = QaHierarchy.assemble(listOf(appWindow(tree)), app, display)

        assertEquals(listOf("Application", "Window", "A", "B", "C", "D"), out.nodes.map { it.type })
        assertEquals(listOf(0, 1, 2, 3, 4, 5), out.nodes.map { it.index })
        assertEquals(listOf(0, 1, 2, 3, 4, 3), out.nodes.map { it.depth })
        assertEquals(listOf(null, 0, 1, 2, 3, 2), out.nodes.map { it.parentIndex })
        assertEquals(display, out.nodes[0].rect)
        assertEquals(full, out.nodes[1].rect)
        assertEquals(0, out.droppedNodes)
        assertFalse(out.truncated)
        assertFalse(out.keyboardVisible)
        assertTrue(out.eligible)
    }

    @Test fun aDroppedNodeIsCountedAndItsChildrenKeepConsistentAncestry() {
        val tree = node(
            "A",
            children = listOf(
                node("B", bounds = null, children = listOf(node("C"))),
                null,
                node("D"),
            ),
        )
        val out = QaHierarchy.assemble(listOf(appWindow(tree)), app, display)

        assertEquals(listOf("Application", "Window", "A", "C", "D"), out.nodes.map { it.type })
        assertEquals(listOf(null, 0, 1, 2, 2), out.nodes.map { it.parentIndex })
        assertEquals(listOf(0, 1, 2, 3, 3), out.nodes.map { it.depth })
        assertEquals(2, out.droppedNodes)
    }

    @Test fun aVisibleNodeWithAnInvertedRectIsDroppedButAnEmptyClippedRectIsKept() {
        val tree = node(
            "A",
            children = listOf(
                node("Inverted", bounds = Bounds(10, 10, 5, 20)),
                node("Clipped", bounds = Bounds(0, 2400, 1080, 2400), visibleToUser = false),
            ),
        )
        val out = QaHierarchy.assemble(listOf(appWindow(tree)), app, display)

        assertEquals(listOf("Application", "Window", "A", "Clipped"), out.nodes.map { it.type })
        assertEquals(1, out.droppedNodes)
    }

    // A pager page scrolled out to the right: Android clips the right edge to the
    // viewport but keeps the true left, so the reported rect is inverted.
    @Test fun aScrolledOutNodeWithAnInvertedClippedRectIsKeptEmptyAtItsOrigin() {
        val page = node(
            "Page",
            bounds = Bounds(2160, 0, 1080, 2089),
            visibleToUser = false,
            children = listOf(node("Title", bounds = Bounds(2625, 1136, 1080, 1210), visibleToUser = false)),
        )
        val pager = node("Pager", bounds = Bounds(0, 0, 1080, 2089), children = listOf(node("Shown"), page))
        val out = QaHierarchy.assemble(listOf(appWindow(pager)), app, display)

        assertEquals(listOf("Application", "Window", "Pager", "Shown", "Page", "Title"), out.nodes.map { it.type })
        assertEquals(listOf(null, 0, 1, 2, 2, 4), out.nodes.map { it.parentIndex })
        assertEquals(Bounds(2160, 0, 2160, 2089), out.nodes[4].rect)
        assertEquals(Bounds(2625, 1136, 2625, 1210), out.nodes[5].rect)
        assertEquals(listOf(false, false), out.nodes.drop(4).map { it.visibleToUser })
        assertEquals(listOf(false, false), out.nodes.drop(4).map { it.hittable })
        assertEquals(0, out.droppedNodes)
    }

    @Test fun aWindowWhoseRootIsUnreadableCountsAsDropped() {
        val out = QaHierarchy.assemble(listOf(appWindow(null)), app, display)

        assertEquals(listOf("Application", "Window"), out.nodes.map { it.type })
        assertEquals(1, out.droppedNodes)
    }

    @Test fun twoAppWindowsAreEmittedBottomToTopInLayerOrder() {
        val modal = appWindow(node("ModalContent"), id = 2, layer = 9, bounds = Bounds(100, 600, 980, 1800))
        val screen = appWindow(node("ScreenContent"), id = 1, layer = 3)
        val out = QaHierarchy.assemble(listOf(modal, screen), app, display)

        assertEquals(
            listOf("Application", "Window", "ScreenContent", "Window", "ModalContent"),
            out.nodes.map { it.type },
        )
        assertEquals(listOf(null, 0, 1, 0, 3), out.nodes.map { it.parentIndex })
        assertEquals(Bounds(100, 600, 980, 1800), out.nodes[3].rect)
        assertFalse(out.eligible)
    }

    @Test fun anInputMethodWindowBecomesOneKeyboardChildOfApplication() {
        val imeBounds = Bounds(0, 1500, 1080, 2400)
        val ime = RawWindow(7, WindowKind.INPUT_METHOD, 20, "com.example.ime", imeBounds, node("Key"))
        val out = QaHierarchy.assemble(listOf(appWindow(node("A")), ime), app, display)

        assertEquals(listOf("Application", "Window", "A", "Keyboard"), out.nodes.map { it.type })
        val keyboard = out.nodes.last()
        assertEquals(imeBounds, keyboard.rect)
        assertEquals(0, keyboard.parentIndex)
        assertEquals(1, keyboard.depth)
        assertTrue(out.keyboardVisible)
    }

    @Test fun anEmptyInputMethodWindowIsNoKeyboard() {
        val ime = RawWindow(7, WindowKind.INPUT_METHOD, 20, "com.example.ime", Bounds(0, 2400, 1080, 2400), null)
        val out = QaHierarchy.assemble(listOf(appWindow(node("A")), ime), app, display)

        assertEquals(listOf("Application", "Window", "A"), out.nodes.map { it.type })
        assertFalse(out.keyboardVisible)
    }

    @Test fun anotherPackagesWindowAboveTheAppBecomesTheSnapshotUnderAnAlertRoot() {
        val dialogBounds = Bounds(80, 900, 1000, 1500)
        val dialog = RawWindow(
            5,
            WindowKind.APPLICATION,
            12,
            "com.android.permissioncontroller",
            dialogBounds,
            node("Dialog", packageName = "com.android.permissioncontroller", children = listOf(node("Allow", packageName = "com.android.permissioncontroller"))),
        )
        val out = QaHierarchy.assemble(listOf(appWindow(node("A")), dialog), app, display)

        assertEquals(listOf("Alert", "Dialog", "Allow"), out.nodes.map { it.type })
        assertNull(out.nodes[0].parentIndex)
        assertEquals(0, out.nodes[0].depth)
        assertEquals(dialogBounds, out.nodes[0].rect)
        assertEquals(listOf(null, 0, 1), out.nodes.map { it.parentIndex })
        assertEquals("com.android.permissioncontroller", out.nodes[2].packageName)
        assertFalse(out.eligible)
    }

    @Test fun anAlertKeepsTheKeyboardSoCoveredDialogTextIsNotRead() {
        val dialog = RawWindow(5, WindowKind.SYSTEM, 12, "android", Bounds(80, 900, 1000, 1500), node("Dialog"))
        val ime = RawWindow(7, WindowKind.INPUT_METHOD, 20, "com.example.ime", Bounds(0, 1500, 1080, 2400), null)
        val out = QaHierarchy.assemble(listOf(appWindow(node("A")), dialog, ime), app, display)

        assertEquals(listOf("Alert", "Dialog", "Keyboard"), out.nodes.map { it.type })
        assertEquals(0, out.nodes[2].parentIndex)
        assertTrue(out.keyboardVisible)
    }

    @Test fun systemBarsAndForeignWindowsBelowOrBesideTheAppAreNotAnAlert() {
        val windows = listOf(
            appWindow(node("A"), layer = 5, bounds = Bounds(0, 0, 1080, 2000)),
            RawWindow(2, WindowKind.SYSTEM, 30, QaHierarchy.SYSTEM_UI_PACKAGE, Bounds(0, 0, 1080, 2400), node("StatusBar")),
            RawWindow(3, WindowKind.APPLICATION, 1, "com.example.launcher", full, node("Launcher")),
            RawWindow(4, WindowKind.APPLICATION, 9, "com.example.pip", Bounds(0, 2000, 1080, 2400), node("Pip")),
        )
        val out = QaHierarchy.assemble(windows, app, display)

        assertEquals(listOf("Application", "Window", "A"), out.nodes.map { it.type })
        assertTrue(out.eligible)
    }

    // Intent: on a device whose launcher draws the navigation bar, the app is read as in front, while a
    // real dialog over it is still recognised. The windows are readings from emulators with Android's
    // plain system image.
    private val launcher3 = "com.android.launcher3"
    private val phoneBar = Bounds(0, 2274, 1080, 2400)

    private fun listed(vararg windows: RawWindow, on: Bounds = display, launcher: String? = launcher3) =
        windows.map { it.copy(launcherBar = QaHierarchy.isLauncherBar(it, launcher, on)) }

    private fun launcherWindow(bounds: Bounds, kind: WindowKind = WindowKind.SYSTEM, focused: Boolean = false, owner: String? = launcher3) =
        RawWindow(8, kind, 12, owner, bounds, node("Launcher window"), focused)

    @Test fun theNavigationBarDrawnByTheLauncherIsNotAnAlert() {
        val tablet = Bounds(0, 0, 2560, 1600)
        val turnedTablet = Bounds(0, 0, 1600, 2560)
        val turnedPhone = Bounds(0, 0, 2400, 1080)
        val readings = listOf(
            Triple("phone", display, phoneBar),
            Triple("turned phone", turnedPhone, Bounds(2274, 0, 2400, 1080)),
            Triple("tablet", tablet, Bounds(0, 1488, 2560, 1600)),
            Triple("turned tablet", turnedTablet, Bounds(0, 2448, 1600, 2560)),
            Triple("tablet whose bar takes touches on its buttons alone", turnedTablet, Bounds(1090, 2376, 1450, 2464)),
        )
        for ((device, on, bar) in readings) {
            val windows = listed(launcherWindow(bar), appWindow(node("A"), bounds = on), on = on)
            val out = QaHierarchy.assemble(windows, app, on)

            assertEquals(device, listOf("Application", "Window", "A"), out.nodes.map { it.type })
            assertTrue(device, out.eligible)
        }
    }

    // The bar is listed above a system dialog, so the dialog is not the top window.
    @Test fun aDialogBelowTheLaunchersNavigationBarIsTheAlert() {
        val notResponding = RawWindow(
            5, WindowKind.SYSTEM, 11, "android", Bounds(28, 911, 1052, 1425), node("Dialog", packageName = "android"), focused = true,
        )
        val prompt = permissionDialog(button("Allow"), button("Don\u2019t allow")).copy(layer = 11)
        for (dialog in listOf(notResponding, prompt)) {
            val front = QaHierarchy.front(listed(launcherWindow(phoneBar), dialog, appWindow(node("A"))), app)
            assertEquals(dialog.packageName, dialog, (front as QaHierarchy.Front.Alert).window)
        }
    }

    // The tablet's app list and the menu of an app icon in its bar both cover the display and take focus.
    @Test fun onlyTheLaunchersBarIsExcused() {
        fun front(window: RawWindow, launcher: String? = launcher3) =
            QaHierarchy.front(listed(window, appWindow(node("A")), launcher = launcher), app)

        assertTrue(front(launcherWindow(phoneBar)) is QaHierarchy.Front.App)
        val covers = mapOf(
            "covers the display" to front(launcherWindow(full)),
            "takes focus" to front(launcherWindow(phoneBar, focused = true)),
            "the launcher's own screen" to front(launcherWindow(phoneBar, kind = WindowKind.APPLICATION)),
            "another package at the bar's place" to front(launcherWindow(phoneBar, owner = "com.example.overlay")),
            "an unreadable package at the bar's place" to front(launcherWindow(phoneBar, owner = null)),
            "an unreadable package on a device that names no launcher" to
                front(launcherWindow(phoneBar, owner = null), launcher = null),
        )
        for ((case, front) in covers) assertTrue(case, front is QaHierarchy.Front.Alert)
    }

    @Test fun aForeignWindowWithAnUnreadablePackageFailsClosedAsAnAlert() {
        val unknown = RawWindow(5, WindowKind.APPLICATION, 12, null, Bounds(0, 0, 500, 500), null)
        val out = QaHierarchy.assemble(listOf(appWindow(node("A")), unknown), app, display)

        assertEquals(listOf("Alert"), out.nodes.map { it.type })
        assertEquals(1, out.droppedNodes)
    }

    @Test fun noAppWindowIsNoSnapshot() {
        val other = RawWindow(3, WindowKind.APPLICATION, 1, "com.example.launcher", full, node("Launcher"))
        assertNull(QaHierarchy.front(listOf(other), app))
    }

    // Keeps a press that closes a full-screen sheet confirmed. The first list is an API 37 emulator's
    // reading right after such a press: the sheet's window is still focused, but its root is gone. The
    // app's own window was listed again 254 ms later.
    private val closingSheet get() = listOf(statusBar, RawWindow(58, WindowKind.APPLICATION, 0, null, full, focused = true))
    private val launcher = RawWindow(3, WindowKind.APPLICATION, 1, "com.example.launcher", full, node("Launcher"))

    private fun awaited(returnsAtMs: Long, then: List<RawWindow>): Pair<QaHierarchy.Front?, Long> {
        var clock = 0L
        val front = QaHierarchy.awaitFront(app, 2_000, { clock }, { clock += it }) {
            if (clock < returnsAtMs) closingSheet else then
        }
        return front to clock
    }

    @Test fun aClosingSheetsWindowWithoutARootIsWaitedOutUntilTheAppIsListedAgain() {
        val (front, waited) = awaited(254, listOf(statusBar, appWindow(node("Home"), id = 51)))

        assertEquals(listOf(51), (front as QaHierarchy.Front.App).windows.map { it.id })
        assertTrue("waited $waited ms", waited in 254L..354L)
    }

    @Test fun anAppWindowThatNeverReturnsEndsTheWaitWithNoFront() {
        assertEquals(null to 2_000L, awaited(Long.MAX_VALUE, emptyList()))
    }

    @Test fun anotherAppTakingTheFrontEndsTheWaitAtOnce() {
        assertEquals(null to 0L, awaited(0, listOf(statusBar, launcher)))
        val (front, waited) = awaited(200, listOf(statusBar, launcher))
        assertNull(front)
        assertTrue("waited $waited ms", waited in 200L..300L)
    }

    @Test fun moreThanSixHundredNodesIsTruncated() {
        val leaves = (1..597).map { node("Leaf$it") }
        val exactly = QaHierarchy.assemble(listOf(appWindow(node("Root", children = leaves))), app, display)
        assertEquals(600, exactly.nodes.size)
        assertFalse(exactly.truncated)

        val over = QaHierarchy.assemble(
            listOf(appWindow(node("Root", children = leaves + node("Leaf598")))),
            app,
            display,
        )
        assertEquals(600, over.nodes.size)
        assertTrue(over.truncated)
    }

    @Test fun visibilitySelectionAndIdentityAreCopiedPerNode() {
        val tree = node(
            "android.widget.FrameLayout",
            children = listOf(
                node(
                    "android.widget.Button",
                    viewId = "com.example.app:id/save",
                    text = "",
                    desc = "Save draft",
                    selected = true,
                ),
                node("android.widget.TextView", text = "Hidden", visibleToUser = false),
                node("android.widget.EditText", desc = "email", password = true, enabled = false),
            ),
        )
        val out = QaHierarchy.assemble(listOf(appWindow(tree)), app, display)
        val (button, hidden, input) = out.nodes.drop(3)

        assertEquals("save", button.identifier)
        assertEquals("Save draft", button.label)
        assertTrue(button.selected)
        assertTrue(button.visibleToUser)
        assertTrue(button.hittable)
        assertFalse(hidden.visibleToUser)
        assertFalse(hidden.hittable)
        assertEquals("Hidden", hidden.label)
        assertEquals("email", input.identifier)
        assertTrue(input.secure)
        assertFalse(input.enabled)
        assertFalse(input.hittable)
        assertFalse(out.nodes[0].hittable)
        assertTrue(out.nodes.all { it.packageName.isNotEmpty() })
    }

    @Test fun aHeadingNodeKeepsItsHeadingFactAndOtherNodesDoNot() {
        val tree = node(
            "android.widget.FrameLayout",
            children = listOf(
                node("android.view.View", text = "Section title", heading = true),
                node("android.widget.TextView", text = "Body"),
            ),
        )
        val out = QaHierarchy.assemble(listOf(appWindow(tree)), app, display)
        val (frame, title, body) = out.nodes.drop(2)

        assertEquals("Section title", title.label)
        assertTrue(title.heading)
        assertFalse(body.heading)
        assertFalse(frame.heading)
        assertFalse(out.nodes[0].heading)
    }

    // A list whose words are all links could not be read as text: a link's words come in a plain view. A panel over one
    // text and one read-only field hid both unseen, because nothing told the core that the field shows text there.
    @Test fun aTextNoOneCanTypeIntoIsAViewsOwnWordsOrCountsByItsPlaceOnly() {
        val view = "android.view.View"
        val nodes = mapOf(
            "link" to node(view, text = "Row 4"),
            "link with a spoken name" to node(view, text = "Row 4", desc = "Open row 4"),
            "spoken name only" to node(view, text = "", desc = "Open row 4"),
            "field" to node(view, text = "Ada").copy(editable = true),
            "field with an input type" to node(view, text = "Ada").copy(editable = true, textField = true),
            "turned-off field" to node(view, text = "Ada", enabled = false).copy(editable = true, textField = true),
            "read-only field" to node(view, text = "Ada").copy(textField = true),
            "empty read-only field" to node(view, text = "", desc = "Name").copy(textField = true),
            "password" to node(view, text = "Ada", password = true),
            "read-only password" to node(view, text = "Ada", password = true).copy(textField = true),
        ).mapValues { (_, raw) -> QaHierarchy.node(raw)!! }

        assertEquals(setOf("link", "link with a spoken name"), nodes.filterValues { it.ownText }.keys)
        assertEquals(
            setOf("read-only field", "password", "read-only password"),
            nodes.filterValues { it.frameOnlyText }.keys,
        )
    }

    // AI-489: the core reads input focus to type into an input the app keeps transparent.
    @Test fun aFocusedNodeKeepsItsFocusFactAndOtherNodesDoNot() {
        val tree = node(
            "android.widget.FrameLayout",
            children = listOf(
                node("android.widget.EditText", visibleToUser = false, focused = true),
                node("android.widget.EditText"),
            ),
        )
        val out = QaHierarchy.assemble(listOf(appWindow(tree)), app, display)
        val (frame, focusedInput, other) = out.nodes.drop(2)

        assertTrue(focusedInput.focused)
        assertFalse(focusedInput.visibleToUser)
        assertFalse(other.focused)
        assertFalse(frame.focused)
        assertFalse(out.nodes[0].focused)
    }

    @Test fun eachNodeKeepsItsOwnScrollableReport() {
        val tree = node(
            "android.widget.ScrollView",
            bounds = full,
            children = listOf(node("android.widget.ScrollView", viewId = "$app:id/list", scrollable = true)),
        )
        val out = QaHierarchy.assemble(listOf(appWindow(tree)), app, display)
        val (wrapper, list) = out.nodes.drop(2)

        assertFalse(wrapper.scrollable)
        assertTrue(list.scrollable)
        assertFalse(out.nodes[0].scrollable)
    }

    // The core ignores a marked node, so an app's own view must never carry the mark.
    @Test fun onlyAndroidsOwnTextHandlesAreMarked() {
        val handles = listOf("insertion_handle", "selection_start_handle", "selection_end_handle")
        val ids = handles.map { "android:id/$it" } + handles.map { "$app:id/$it" } + handles + null
        val tree = node("android.widget.FrameLayout", children = ids.map { node("android.view.View", viewId = it) })
        val out = QaHierarchy.assemble(listOf(appWindow(tree)), app, display)

        assertEquals(handles + handles + handles + "", out.nodes.drop(3).map { it.identifier })
        assertEquals(List(3) { true } + List(7) { false }, out.nodes.drop(3).map { it.textHandle })
    }

    // Intent: a label two password fields share must not pass for the testID of either one.
    @Test fun anIdentifierThatIsOnlyTheContentDescriptionSaysSo() {
        val tree = node(
            "android.widget.FrameLayout",
            children = listOf(
                node("android.widget.EditText", desc = "Password", password = true),
                node("android.widget.EditText", viewId = "login_password", desc = "Password", password = true),
                node("android.widget.EditText", viewId = "$app:id/", desc = "Password", password = true),
                node("android.widget.EditText", text = "Password", password = true),
            ),
        )
        val out = QaHierarchy.assemble(listOf(appWindow(tree)), app, display)
        val inputs = out.nodes.drop(3)

        assertEquals(listOf("Password", "login_password", "Password", ""), inputs.map { it.identifier })
        assertEquals(listOf(true, false, true, false), inputs.map { it.identifierIsLabel })
    }

    private fun appAlert(
        panelOwner: String = app,
        buttonId: String = "android:id/button2",
        owner: String = app,
        focused: Boolean = true,
    ) = RawWindow(
        19, WindowKind.APPLICATION, 12, owner, Bounds(80, 900, 1000, 1500),
        node(
            "android.widget.FrameLayout",
            packageName = owner,
            children = listOf(node(
                "android.widget.LinearLayout", viewId = "$panelOwner:id/parentPanel", packageName = owner,
                children = listOf(node(
                    "android.widget.LinearLayout", viewId = "$panelOwner:id/buttonPanel", packageName = owner,
                    children = listOf(node(
                        "android.widget.Button", text = "Keep editing", viewId = buttonId, packageName = owner,
                    )),
                )),
            )),
        ),
        focused = focused,
    )

    @Test fun anAppAlertMarksItsWindowAndPreservesLegacyNodes() {
        val behind = appWindow(node("ActivityBehind"))
        val alert = appAlert()
        val out = QaHierarchy.assemble(listOf(behind, alert), app, display)
        val unmarked = QaHierarchy.assemble(listOf(behind, alert.copy(focused = false)), app, display)
        assertEquals(out.nodes, unmarked.nodes)
        assertTrue(out.nodes.any { it.type == "ActivityBehind" })
        assertEquals(3, out.appAlertWindowIndex)
        assertEquals("Window", out.nodes[out.appAlertWindowIndex!!].type)
        assertEquals(alert.id, out.nodes[out.appAlertWindowIndex!!].windowId)
        assertFalse(out.eligible)
        val sole = QaHierarchy.assemble(listOf(alert), app, display)
        assertEquals(1, sole.appAlertWindowIndex)
        assertTrue(sole.eligible)
        val platform = QaHierarchy.assemble(listOf(appAlert(panelOwner = "android")), app, display)
        assertEquals(1, platform.appAlertWindowIndex)
    }

    @Test fun appAlertConfirmationRequiresTheSameWindowAndCurrentProof() {
        val alert = appAlert()
        fun snapshot(window: RawWindow) = QaHierarchy.assemble(listOf(window), app, display)
        val before = snapshot(alert)
        assertEquals(1, QaHierarchy.confirmedAppAlertWindow(before, snapshot(alert)))
        assertNull(QaHierarchy.confirmedAppAlertWindow(before, snapshot(alert.copy(focused = false))))
        assertNull(QaHierarchy.confirmedAppAlertWindow(before, snapshot(alert.copy(id = 83))))
    }

    @Test fun normalPanelsAndForegroundForeignAlertsKeepTheirOwnRoutes() {
        val behind = appWindow(node("ActivityBehind"))
        val notAnAlert = appAlert(buttonId = "$app:id/button2")
        assertNull(QaHierarchy.assemble(listOf(behind, notAnAlert), app, display).appAlertWindowIndex)
        for (window in listOf(
            appAlert(focused = false),
            appAlert(panelOwner = "other.package"),
            appAlert().copy(layer = behind.layer),
        )) {
            assertNull(QaHierarchy.assemble(listOf(behind, window), app, display).appAlertWindowIndex)
        }
        val foreign = permissionDialog(button("Allow")).copy(layer = 15)
        assertEquals(
            "Alert",
            QaHierarchy.assemble(listOf(behind, appAlert(), foreign), app, display).nodes.first().type,
        )
        assertEquals("NO_SYSTEM_DIALOG", refusal(QaHierarchy.dialogMatch(
            QaHierarchy.front(listOf(behind, appAlert()), app), listOf("Keep editing"), QaHierarchy.SYSTEM_DIALOG_OWNERS,
        )))
    }

    private val permissions = "com.google.android.permissioncontroller"

    private fun permissionDialog(vararg buttons: RawNode, id: Int = 5, owner: String = permissions) = RawWindow(
        id,
        WindowKind.APPLICATION,
        12,
        owner,
        Bounds(80, 900, 1000, 1500),
        node(
            "android.widget.LinearLayout",
            packageName = owner,
            children = listOf(node("android.widget.TextView", text = "Allow Test App to send you notifications?", packageName = owner)) +
                buttons.toList(),
        ),
    )

    private fun button(text: String?, desc: String? = null, enabled: Boolean = true) =
        node("android.widget.Button", text = text, desc = desc, packageName = permissions, enabled = enabled)

    private fun dialogFront(vararg windows: RawWindow) =
        QaHierarchy.front(listOf(appWindow(node("A"))) + windows.toList(), app)

    private fun refusal(match: QaHierarchy.DialogMatch): String? = (match as? QaHierarchy.DialogMatch.Refused)?.code

    @Test fun oneEnabledButtonWithARequestedLabelInAnOwnedDialogIsTheMatch() {
        val front = dialogFront(permissionDialog(button("Allow"), button("Don\u2019t allow")))
        val match = QaHierarchy.dialogMatch(front, listOf("Don\u2019t allow"), QaHierarchy.SYSTEM_DIALOG_OWNERS)

        assertEquals(QaHierarchy.DialogMatch.Button(5, listOf(2), "Don\u2019t allow"), match)
    }

    @Test fun aDuplicateLabelIsRefusedAsAmbiguous() {
        val front = dialogFront(permissionDialog(button("Allow"), button("Allow")))
        val match = QaHierarchy.dialogMatch(front, listOf("Allow"), QaHierarchy.SYSTEM_DIALOG_OWNERS)

        assertEquals("TARGET_AMBIGUOUS", refusal(match))
    }

    @Test fun anotherAppsDialogIsNeverASystemDialogEvenWithAnOk() {
        val front = dialogFront(permissionDialog(button("OK"), owner = "com.example.other"))
        val match = QaHierarchy.dialogMatch(front, listOf("OK"), QaHierarchy.SYSTEM_DIALOG_OWNERS)

        assertEquals("NO_SYSTEM_DIALOG", refusal(match))
    }

    @Test fun theAppInFrontGivesNoDialog() {
        val front = QaHierarchy.front(listOf(appWindow(node("A", children = listOf(node("Allow", text = "Allow"))))), app)
        val match = QaHierarchy.dialogMatch(front, listOf("Allow"), QaHierarchy.SYSTEM_DIALOG_OWNERS)

        assertTrue(front is QaHierarchy.Front.App)
        assertEquals("NO_SYSTEM_DIALOG", refusal(match))
        assertEquals("NO_SYSTEM_DIALOG", refusal(QaHierarchy.dialogMatch(null, listOf("Allow"), QaHierarchy.SYSTEM_DIALOG_OWNERS)))
    }

    @Test fun aDisabledButtonOrOneNamedOnlyByItsDescriptionIsNoMatch() {
        val front = dialogFront(permissionDialog(button("Allow", enabled = false), button(null, desc = "Allow")))
        val match = QaHierarchy.dialogMatch(front, listOf("Allow"), QaHierarchy.SYSTEM_DIALOG_OWNERS)

        assertEquals("NO_SYSTEM_DIALOG", refusal(match))
    }

    @Test fun theAlertIsClosedWhenTheAppIsInFrontAndItsWindowIsGone() {
        val before = dialogFront(permissionDialog(button("Allow"))) as QaHierarchy.Front.Alert

        assertTrue(QaHierarchy.closed(before, listOf(appWindow(node("A"))), app))
    }

    @Test fun aDifferentAlertWindowAfterTheTapIsNotClosed() {
        val before = dialogFront(permissionDialog(button("Allow"))) as QaHierarchy.Front.Alert
        val after = listOf(appWindow(node("A")), permissionDialog(button("Allow"), id = 9))

        assertFalse(QaHierarchy.closed(before, after, app))
    }

    @Test fun aTapWithNoClosureIsNotClosed() {
        val dialog = permissionDialog(button("Allow"))
        val before = dialogFront(dialog) as QaHierarchy.Front.Alert

        assertFalse(QaHierarchy.closed(before, listOf(appWindow(node("A")), dialog), app))
    }

    @Test fun theAlertWindowStillListedBehindTheAppIsNotClosed() {
        val before = dialogFront(permissionDialog(button("Allow"))) as QaHierarchy.Front.Alert
        val after = listOf(appWindow(node("A"), layer = 20), permissionDialog(button("Allow")))

        assertFalse(QaHierarchy.closed(before, after, app))
        assertFalse(QaHierarchy.closed(before, emptyList(), app))
    }

    private val statusBar = RawWindow(2, WindowKind.SYSTEM, 30, QaHierarchy.SYSTEM_UI_PACKAGE, Bounds(0, 0, 1080, 142), node("StatusBar"))

    @Test fun theStatusBarInFrontOfTheAppIsMeasured() {
        val shown = listOf(statusBar, appWindow(node("A")))

        assertEquals(142, QaHierarchy.statusBarBottom(shown, app, display))
        assertNull(QaHierarchy.statusBarBottom(listOf(appWindow(node("A"))), app, display))
        assertNull(QaHierarchy.statusBarBottom(listOf(statusBar), app, display))
        assertNull(QaHierarchy.statusBarBottom(listOf(statusBar, appWindow(node("A"), layer = 40)), app, display))
    }

    @Test fun otherSystemWindowsAreNotTheStatusBar() {
        fun measured(bounds: Bounds, kind: WindowKind = WindowKind.SYSTEM) =
            QaHierarchy.statusBarBottom(listOf(statusBar.copy(kind = kind, bounds = bounds), appWindow(node("A"))), app, display)

        assertNull("open notification shade", measured(full))
        assertNull("navigation bar", measured(Bounds(0, 2274, 1080, 2400)))
        assertNull("bubble in the corner", measured(Bounds(0, 0, 160, 300)))
        assertNull("empty bar", measured(Bounds(0, 0, 1080, 0)))
        assertNull("SystemUI activity", measured(Bounds(0, 0, 1080, 142), WindowKind.APPLICATION))
    }

    // Intent: only SystemUI's window counts as the status bar. An app's own overlay, such
    // as a full-width banner, takes the app's touches, so it must not push a swipe down.
    @Test fun theAppsOwnBannerAtTheTopIsNotTheStatusBar() {
        val banner = RawWindow(6, WindowKind.SYSTEM, 35, app, Bounds(0, 0, 1080, 300), node("Banner"))

        assertEquals(142, QaHierarchy.statusBarBottom(listOf(banner, statusBar, appWindow(node("A"))), app, display))
        assertNull(QaHierarchy.statusBarBottom(listOf(banner, appWindow(node("A"))), app, display))
    }

    @Test fun aSystemDialogStandingInForTheAppWindowIsTheAlert() {
        val windows = listOf(statusBar, permissionDialog(button("Allow"), button("Don’t allow")))
        val front = QaHierarchy.front(windows, app)
        val out = QaHierarchy.assemble(windows, app, display)

        assertEquals(5, (front as QaHierarchy.Front.Alert).window.id)
        assertEquals(
            listOf("Alert", "android.widget.LinearLayout", "android.widget.TextView", "android.widget.Button", "android.widget.Button"),
            out.nodes.map { it.type },
        )
        assertFalse(out.eligible)
        assertEquals(
            QaHierarchy.DialogMatch.Button(5, listOf(2), "Don’t allow"),
            QaHierarchy.dialogMatch(front, listOf("Don’t allow"), QaHierarchy.SYSTEM_DIALOG_OWNERS),
        )
    }

    @Test fun anotherAppsWindowStandingInForTheAppIsNoSnapshot() {
        val other = RawWindow(3, WindowKind.APPLICATION, 12, "com.example.other", full, node("Other"))
        val windows = listOf(statusBar, other, permissionDialog(button("OK"), owner = permissions).copy(layer = 9))

        assertNull(QaHierarchy.front(windows, app))
    }

    @Test fun theStandInAlertIsClosedOnlyWhenTheAppWindowIsBack() {
        val prompt = permissionDialog(button("Allow"), button("Don’t allow"))
        val before = QaHierarchy.front(listOf(statusBar, prompt), app) as QaHierarchy.Front.Alert

        assertTrue(QaHierarchy.closed(before, listOf(statusBar, appWindow(node("A"))), app))
        assertFalse(QaHierarchy.closed(before, listOf(statusBar, prompt), app))
        assertFalse(QaHierarchy.closed(before, listOf(statusBar), app))
        assertFalse(QaHierarchy.closed(before, listOf(statusBar, appWindow(node("A")), permissionDialog(button("Allow"), id = 9)), app))
    }

    // AI-859: a QA read refreshes each eligible text leaf once and copies only that fresh sample.
    private class Live(
        var className: String? = QaHierarchy.REFRESHED_LEAF_CLASS,
        var text: String? = null,
        var desc: String? = null,
        var resource: String? = null,
        var packageName: String? = "com.example.app",
        var window: Int = 1,
        var visible: Boolean = true,
        var editable: Boolean = false,
        var password: Boolean = false,
        var children: List<Live> = emptyList(),
    ) {
        fun snapshot() = Live(className, text, desc, resource, packageName, window, visible, editable, password, children)
    }

    private class Handle(val source: Live, val view: Live, val parent: Live?)

    private class FakeTree(roots: List<Live>) : QaHierarchy.LiveTree<Handle> {
        val stale = mutableMapOf<Live, Live>()
        val refreshResult = mutableMapOf<Live, String>()
        val reparent = mutableMapOf<Live, Live?>()
        val swappedTo = mutableMapOf<Live, Live>()
        val parents = mutableMapOf<Live, Live>()
        var onRefresh: () -> Unit = {}
        var refreshes = 0
        var parentReads = 0
        var released = 0
        var owned = 0
        val rawOn = mutableListOf<Handle>()

        init {
            fun link(node: Live) {
                node.children.forEach { parents[it] = node; link(it) }
            }
            roots.forEach(::link)
        }

        fun root(live: Live) = Handle(live, live.snapshot(), null)

        override fun childCount(node: Handle) = node.view.children.size
        override fun child(parent: Handle, index: Int): Handle {
            val source = parent.view.children[index]
            owned += 1
            return Handle(source, stale[source] ?: source.snapshot(), parent.source)
        }
        override fun shape(node: Handle) = QaHierarchy.LeafShape(
            node.view.packageName, node.view.window, node.view.className, node.view.resource,
            node.view.children.size, node.view.visible, node.view.editable, node.view.password,
        )
        override fun refreshedCopy(node: Handle): Handle? {
            refreshes += 1
            onRefresh()
            when (refreshResult[node.source]) {
                "false" -> return null
                "throw" -> throw IllegalStateException("refresh")
            }
            owned += 1
            val source = swappedTo[node.source] ?: node.source
            return Handle(source, source.snapshot(), if (source in reparent) reparent[source] else parents[source])
        }
        override fun parent(node: Handle): Handle? {
            parentReads += 1
            val parent = node.parent ?: return null
            owned += 1
            return Handle(parent, parent.snapshot(), parents[parent])
        }
        override fun sameSource(a: Handle, b: Handle) = a.source === b.source
        override fun raw(node: Handle, children: List<RawNode?>, handle: Handle?): RawNode {
            rawOn.add(node)
            return RawNode(
                className = node.view.className, text = node.view.text, contentDescription = node.view.desc,
                viewIdResourceName = node.view.resource, packageName = node.view.packageName,
                bounds = Bounds(0, 0, 100, 100), enabled = true, visibleToUser = node.view.visible,
                selected = false, checked = false, password = node.view.password, heading = false,
                children = children, editable = node.view.editable, handle = handle,
            )
        }
        override fun release(node: Handle) {
            released += 1
        }
    }

    private fun allowance(
        totalNanos: Long = 1_000_000_000L,
        nanos: () -> Long = { 0L },
        uptime: () -> Long = { 0L },
        deadline: Long? = null,
    ) = QaHierarchy.SampleAllowance(totalNanos, nanos, uptime, deadline)

    private fun enumerate(
        tree: FakeTree,
        windows: List<Pair<RawWindow, Live>>,
        allowance: QaHierarchy.SampleAllowance? = allowance(),
        handles: MutableList<Handle>? = null,
    ) = QaHierarchy.enumerate(windows.map { (w, r) -> w to tree.root(r) }, app, display, tree, handles, allowance)!!

    private fun leaf(text: String?, id: String, desc: String? = null, window: Int = 1) =
        Live(text = text, desc = desc, resource = "$app:id/$id", window = window)

    private fun frame(vararg children: Live, window: Int = 1) =
        Live(className = "android.widget.FrameLayout", window = window, children = children.toList())

    private fun List<QaHierarchy.QaNode>.id(identifier: String) = single { it.identifier == identifier }

    @Test fun eligibleLeafUsesOneFreshSampleWithoutKnowingItsNextLabel() {
        val count = leaf("Button presses 1", "count")
        val blankToText = leaf("Submits 1", "submits", desc = "Submits")
        val textToBlank = leaf("", "blurs", desc = "Blurs")
        val excluded = listOf(
            Live(className = "android.widget.Button", text = "Go 1", resource = "$app:id/go"),
            Live(text = "Untagged 1", desc = "untagged"),
            leaf("Hidden 1", "hidden").apply { visible = false },
            leaf("Field 1", "field").apply { editable = true },
            leaf("Secret 1", "secret").apply { password = true },
            leaf("Box 1", "box").apply { children = listOf(Live(className = "android.view.View", desc = "inner")) },
            leaf("Foreign 1", "foreign").apply { packageName = "com.example.other" },
        )
        val root = frame(count, blankToText, textToBlank, *excluded.toTypedArray())
        val tree = FakeTree(listOf(root))
        tree.stale[count] = count.snapshot().apply { text = "Button presses 0" }
        tree.stale[blankToText] = blankToText.snapshot().apply { text = "" }
        tree.stale[textToBlank] = textToBlank.snapshot().apply { text = "Blurs 0" }
        for (other in excluded) tree.stale[other] = other.snapshot().apply { text = text!!.replace(" 1", " 0") }

        val out = enumerate(tree, listOf(appWindow(null) to root))
        val nodes = out.assembled.nodes

        assertEquals("the refreshed counter reads its committed label", "Button presses 1", nodes.id("count").label)
        assertTrue(nodes.id("count").hasText)
        assertEquals("blank text becomes the fresh text", "Submits 1", nodes.id("submits").label)
        assertEquals("cleared text falls back to the description", "Blurs", nodes.id("blurs").label)
        assertFalse(nodes.id("blurs").hasText)
        assertEquals(listOf(true, true, true), listOf("count", "submits", "blurs").map { nodes.id(it).source!!.sampled })
        for (id in listOf("go", "untagged", "hidden", "field", "secret", "box", "foreign")) {
            assertFalse("$id keeps the existing read", nodes.id(id).source!!.sampled)
            assertTrue("$id keeps the existing read", nodes.id(id).label.endsWith(" 0"))
        }
        assertEquals("one refresh per eligible leaf", 3, tree.refreshes)
        assertEquals("one traversal-parent read per eligible leaf", 3, tree.parentReads)
        assertTrue("an eligible leaf's own cached text is never copied", tree.rawOn.none { it.view.text == "Button presses 0" })
        assertEquals(0, out.assembled.droppedNodes)
        assertFalse(out.sampleFailed)
        assertEquals("every owned copy, parent and child is released", tree.owned, tree.released)
        val frameIndex = nodes.single { it.type == "android.widget.FrameLayout" }.index
        assertTrue(nodes.filter { it.identifier != "inner" && it.index > frameIndex }.all { it.parentIndex == frameIndex })
        assertEquals(nodes.id("box").index, nodes.id("inner").parentIndex)
    }

    @Test fun aWindowRootAndAnAlertTakeTheExistingPathAndHandlesStayRequestLocal() {
        val rootLeaf = leaf("Root 1", "root")
        val tree = FakeTree(listOf(rootLeaf))
        val rootOut = enumerate(tree, listOf(appWindow(null) to rootLeaf))
        assertEquals(0, tree.refreshes)
        assertFalse(rootOut.assembled.nodes.id("root").source!!.sampled)

        val dialogLeaf = leaf("Allow 1", "allow").apply { packageName = permissions; window = 5 }
        val dialogRoot = frame(dialogLeaf, window = 5).apply { packageName = permissions }
        val appCount = leaf("Button presses 1", "count")
        val appRoot = frame(appCount)
        val alertTree = FakeTree(listOf(dialogRoot, appRoot))
        val alertOut = enumerate(alertTree, listOf(appWindow(null) to appRoot, permissionDialog().copy(root = null) to dialogRoot))
        assertEquals("Alert", alertOut.assembled.nodes.first().type)
        assertEquals("a foreign front window is never sampled", 0, alertTree.refreshes)

        val count = leaf("Button presses 1", "count")
        val parent = frame(count)
        val held = FakeTree(listOf(parent))
        val handles = mutableListOf<Handle>()
        val kept = enumerate(held, listOf(appWindow(null) to parent), handles = handles).assembled.nodes.id("count").source!!
        assertTrue(kept.sampled)
        assertTrue("the presence handle is the original child", (kept.handle as Handle) in handles)
        assertEquals(count, (kept.handle as Handle).source)
        assertEquals("the traversal parent is kept with it", parent, (kept.sampledParent as Handle).source)
        val unheld = enumerate(FakeTree(listOf(parent)), listOf(appWindow(null) to parent)).assembled.nodes.id("count").source!!
        assertNull(unheld.handle)
        assertNull(unheld.sampledParent)
        assertFalse(QaHierarchy.enumerate(listOf(appWindow(null) to held.root(parent)), app, display, held, null, null)!!
            .assembled.nodes.id("count").source!!.sampled)
    }

    @Test fun refreshFailureOrChangedBindingDropsTheLeaf() {
        val other = leaf("Button presses 1", "count")
        val cases = listOf<Pair<String, (FakeTree, Live, Live) -> Unit>>(
            "refresh false" to { t, c, _ -> t.refreshResult[c] = "false" },
            "refresh throws" to { t, c, _ -> t.refreshResult[c] = "throw" },
            "same label, different source" to { t, c, _ -> t.swappedTo[c] = other },
            "changed parent" to { t, c, _ -> t.reparent[c] = frame() },
            "lost parent" to { t, c, _ -> t.reparent[c] = null },
            "changed window" to { _, c, _ -> c.window = 2 },
            "changed resource" to { _, c, _ -> c.resource = "$app:id/other" },
            "changed class" to { _, c, _ -> c.className = "android.widget.Button" },
            "became editable" to { _, c, _ -> c.editable = true },
            "became secure" to { _, c, _ -> c.password = true },
            "became hidden" to { _, c, _ -> c.visible = false },
            "leaf became a parent" to { _, c, _ -> c.children = listOf(Live(className = "android.view.View")) },
        )
        for ((name, change) in cases) {
            val count = leaf("Button presses 1", "count")
            val sibling = leaf("Submits 0", "submits")
            val after = Live(className = "android.widget.Button", desc = "after")
            val root = frame(count, sibling, after)
            val tree = FakeTree(listOf(root, other))
            tree.stale[count] = count.snapshot().apply { text = "Button presses 0" }
            change(tree, count, root)
            val out = enumerate(tree, listOf(appWindow(null) to root))
            val nodes = out.assembled.nodes
            assertEquals(name, 1, out.assembled.droppedNodes)
            assertTrue(name, out.sampleFailed)
            assertTrue("$name: no stale or substituted counter", nodes.none { it.label.startsWith("Button presses") })
            assertEquals(name, "Submits 0", nodes.id("submits").label)
            val frameIndex = nodes.single { it.type == "android.widget.FrameLayout" }.index
            assertEquals(name, listOf(frameIndex, frameIndex), listOf(nodes.id("submits").parentIndex, nodes.id("after").parentIndex))
            assertEquals("$name: one refresh per eligible leaf", 2, tree.refreshes)
            assertEquals("$name: every owned handle is released", tree.owned, tree.released)
        }
    }

    @Test fun samplingBudgetIsSharedAndNeverReturnsCachedTail() {
        var now = 0L
        val first = (1..3).map { leaf("A$it new", "a$it") }
        val second = (1..3).map { leaf("B$it new", "b$it", window = 2) }
        val top = frame(*first.toTypedArray())
        val modal = frame(*second.toTypedArray(), window = 2)
        val tree = FakeTree(listOf(top, modal))
        (first + second).forEach { tree.stale[it] = it.snapshot().apply { text = text!!.replace("new", "old") } }
        tree.onRefresh = { now += 300 }
        val windows = listOf(
            appWindow(null) to top,
            appWindow(null, id = 2, layer = 9, bounds = Bounds(100, 600, 980, 1800)) to modal,
        )
        val out = enumerate(tree, windows, allowance(totalNanos = 1_000, nanos = { now }))
        val nodes = out.assembled.nodes

        assertEquals("the allowance spans both windows", 4, tree.refreshes)
        assertEquals(listOf("A1 new", "A2 new", "A3 new"), listOf("a1", "a2", "a3").map { nodes.id(it).label })
        assertTrue("the sample that reached the limit is discarded", nodes.none { it.identifier == "b1" })
        assertTrue("no cached tail", nodes.none { it.label.endsWith(" old") })
        assertEquals(3, out.assembled.droppedNodes)
        assertTrue(out.sampleFailed)
        assertEquals(tree.owned, tree.released)

        val shared = allowance(totalNanos = 1_000, nanos = { now })
        now = 0
        val again = FakeTree(listOf(top))
        again.onRefresh = { now += 300 }
        enumerate(again, listOf(windows[0]), shared)
        val later = enumerate(again, listOf(windows[0]), shared)
        assertEquals("a later enumeration of the same request shares the allowance", 4, again.refreshes)
        assertEquals(3, later.assembled.droppedNodes)

        var uptime = 0L
        val deadlined = FakeTree(listOf(top))
        deadlined.onRefresh = { uptime += 50 }
        val late = enumerate(deadlined, listOf(windows[0]), allowance(uptime = { uptime }, deadline = 100))
        assertEquals("the request deadline stops sampling", 2, deadlined.refreshes)
        assertEquals("the last sample ending at the deadline is not used", listOf("A1 new"), late.assembled.nodes.filter { it.identifier.startsWith("a") }.map { it.label })
        assertEquals(2, late.assembled.droppedNodes)
    }

    private fun appWindow(
        root: RawNode?,
        id: Int = 1,
        layer: Int = 3,
        bounds: Bounds = full,
    ) = RawWindow(id, WindowKind.APPLICATION, layer, app, bounds, root)

    private fun node(
        className: String,
        bounds: Bounds? = Bounds(0, 0, 100, 100),
        children: List<RawNode?> = emptyList(),
        viewId: String? = null,
        text: String? = null,
        desc: String? = null,
        packageName: String = app,
        visibleToUser: Boolean = true,
        selected: Boolean = false,
        password: Boolean = false,
        enabled: Boolean = true,
        heading: Boolean = false,
        focused: Boolean = false,
        scrollable: Boolean = false,
    ) = RawNode(
        className = className,
        text = text,
        contentDescription = desc,
        viewIdResourceName = viewId,
        packageName = packageName,
        bounds = bounds,
        enabled = enabled,
        visibleToUser = visibleToUser,
        selected = selected,
        checked = false,
        password = password,
        heading = heading,
        children = children,
        focused = focused,
        scrollable = scrollable,
    )
}
