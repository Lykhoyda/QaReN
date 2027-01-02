/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.Instrumentation
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Point
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.text.InputType
import android.util.Base64
import android.view.InputDevice
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.WindowInsets
import android.view.WindowManager
import android.view.Display
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import androidx.test.uiautomator.By
import androidx.test.uiautomator.StaleObjectException
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.util.regex.Pattern
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.roundToInt

// GH #581: "none" requires read-back proof the field is unchanged; any
// clear/keyevent pass promotes to "observed"; unprovable states are "possible".
enum class MutationDisposition(val wire: String) {
    NONE("none"),
    OBSERVED("observed"),
    POSSIBLE("possible"),
}

open class TypedRunnerException(
    val code: String,
    message: String,
    val mutation: MutationDisposition,
) : IllegalStateException(message)

class NoTextInputTargetException(message: String) :
    TypedRunnerException("NO_TEXT_INPUT_TARGET", message, MutationDisposition.NONE)

class TextTargetFocusFailedException(message: String) :
    TypedRunnerException("TEXT_TARGET_FOCUS_FAILED", message, MutationDisposition.NONE)

// cover: the clickable node drawn above the target, in the snapshot's frame and identifier terms; absent when
// a higher window covers the point.
class FocusTargetOccludedException(message: String, val cover: JSONObject? = null) :
    TypedRunnerException("FOCUS_TARGET_OCCLUDED", message, MutationDisposition.NONE)

// Story 10 (#391): distinct from "no target" so the bridge descends to its
// clear-first Maestro tier instead of re-tapping a healthy focus.
class SetTextRejectedException(message: String, mutation: MutationDisposition) :
    TypedRunnerException("SET_TEXT_REJECTED", message, mutation)

// A scoped Back refused at its focus reads; the receipt names the reads, never a package.
class BackGuardRefusal(val guard: JSONObject, mutation: MutationDisposition) :
    TypedRunnerException("QA_FRONT_BLOCKED", "QA_FRONT_BLOCKED", mutation)

class AccessibilityUnavailableException(message: String) : IllegalStateException(message)
class ExactPressException(
    val pressCode: String,
    val mutation: String,
    val reason: String,
    message: String,
) : IllegalStateException(message)

class CommandDispatcher(
    private val instrumentation: Instrumentation,
    private val journal: CommandJournal = CommandJournal(),
    instanceId: String? = null,
) {
    val gate = RecoveryGate(instanceId, android.os.Process.myPid(), readerBirthTicks())
    private val device: UiDevice = UiDevice.getInstance(instrumentation)

    companion object {
        // The live focus section only: a full dump can print an earlier ANR's saved focus first.
        internal val FOCUS_DUMP =
            if (Build.VERSION.SDK_INT >= 29) "dumpsys window displays" else "dumpsys window windows"
        internal const val NOTIFICATION_DUMP = ToastProbe.NOTIFICATION_DUMP

        val SUPPORTED_COMMANDS = listOf(
            "snapshot", "tap", "press", "type", "fill", "verifyInput", "drag", "swipe",
            "scroll", "screenshot", "back", "dismissKeyboard", "keyboard", "longPress",
            "pinch", "findText", "isWindowUpdating", "status", "systemAlertTap", PlayProtectPrompt.COMMAND,
            KeyboardHidePolicy.STATE_COMMAND, KeyboardHidePolicy.HIDE_COMMAND,
        )

        private val INPUT_COMMANDS = setOf(
            "tap", "press", "type", "fill", "drag", "swipe", "scroll", "back",
            "dismissKeyboard", "keyboard", "longPress", "pinch", "systemAlertTap",
        )
        // The reads that follow an answered press. A refusal here cancels a press that may have landed.
        private val SETTLE_READS = setOf("isWindowUpdating", "snapshot")

        // A closing full-screen sheet left the app without a readable window for 254 ms on a loaded API 37 emulator.
        private const val APP_WINDOW_RETURN_MS = 2_000L
        private const val OTHER_LABEL = "\u0000"

        // GH #378: cold-start-only relaunch wait. The windows-based fast-path below
        // means this is reached only on a confirmed cold state (no app window, hence
        // no IME to stall By.pkg), so it no longer needs shortening to dodge the IME
        // stall. Kept at the original 10s: a genuinely cold RN/debug app can take
        // several seconds to expose its first By.pkg node, and slow verbs
        // (snapshot/type) get 35s client-side — a tighter cap would regress
        // cold-launch success without helping the stall the windows check already ends.
        const val FOREGROUND_READY_TIMEOUT_MS = 10_000L

        // Within the client's 10s command budget: the dialog animates out and the app's window returns.
        const val SYSTEM_ALERT_CLOSE_TIMEOUT_MS = 3_000L

        // The WindowManager focus read before a scoped Back; past it the focus counts as unknown.
        const val BACK_FOCUS_READ_MS = 2_000L

        // GH #581: actual Android input class spellings — fully qualified only
        // (RN TextInput reports android.widget.EditText; bare names never match).
        val INPUT_CLASS_PATTERN: Pattern =
            Pattern.compile(".+\\.(\\w*EditText|\\w*AutoCompleteTextView)$")

        const val CLICKABLE_ANCESTOR_MAX_DEPTH = 16

        // Past this many nodes the painted-cover read gives up, which leaves the tap to the other checks.
        const val PAINT_MAX_NODES = 5_000

        // Longer than the platform's own activity transition, 450 ms at normal animation speed.
        const val PAINT_RECHECK_MS = 500L

        const val OCCLUDED_MESSAGE =
            "FOCUS_TARGET_OCCLUDED: the tap point is covered by another element; no tap was performed"

        const val SYSTEM_UI_OPT_IN_HINT =
            "For system UI outside the app, call device_find with includeSystemUi=true " +
                "and action=\"click\"."
    }

    init {
        val ua = instrumentation.uiAutomation
        val info = ua.serviceInfo
        if (info != null) {
            info.flags = info.flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
            ua.serviceInfo = info
        }
    }

    private class InputEdge(val app: String) {
        var attempted = false
    }

    private val inputMonitor = Any()
    private val inputEdge = ThreadLocal<InputEdge?>()
    private val decline = PlayProtectDecline(SystemClock::uptimeMillis)

    fun dispatch(cmd: JSONObject): JSONObject {
        val command = cmd.getString("command")
        val appPackage = cmd.optString("appBundleId").ifBlank { null }
        val edgeApp = appPackage?.takeIf { cmd.opt("qaFrontEdge") == true }

        if (cmd.has("qaReadOnly") && cmd.opt("qaReadOnly") !is Boolean) {
            return error("INVALID_ARGUMENT", "qaReadOnly must be a boolean")
        }
        if (cmd.has("platformPresence")) {
            val budget = cmd.opt("presenceBudgetMs")
            if (cmd.opt("platformPresence") != true || command != "snapshot" || !cmd.optBoolean("qaReadOnly", false) ||
                budget !is Int || budget <= 0
            ) {
                return error("INVALID_ARGUMENT", "platformPresence needs a QA snapshot with a positive integer presenceBudgetMs")
            }
        }
        // A run with a private list asks for the toast this way. Waiting for it would take the time of the caller's step.
        // An absence check waits for a toast of its own, so there is no second read beside it.
        val listed = command == "snapshot" && cmd.optBoolean("toastBeside", false)
        val listedSince = if (listed) System.nanoTime() else null
        val toastBeside = appPackage
            ?.takeIf { listed && !cmd.optBoolean("includeToast", false) }
            ?.let { ToastProbe.beside(cmd.optString("commandId"), it, toastDump) }
        if (cmd.optBoolean("qaReadOnly", false)) {
            val front = appPackage
                ?.takeIf {
                    command in setOf(
                        "snapshot", "verifyInput", "isWindowUpdating", "findText", "screenshot", "status",
                        KeyboardHidePolicy.STATE_COMMAND,
                    )
                }
                ?.let {
                    val budgetMs = if (command in SETTLE_READS) APP_WINDOW_RETURN_MS else 0L
                    QaHierarchy.awaitFront(it, budgetMs, SystemClock::uptimeMillis, SystemClock::sleep, ::liveWindows)
                }
                ?: return error("ACTION_CONTEXT_CHANGED", "QA read requires the unchanged foreground target; no recovery attempted")
            if (edgeApp != null && front is QaHierarchy.Front.Alert && front.window.packageName == PlayProtectPrompt.OWNER) {
                return error(
                    "ACTION_CONTEXT_CHANGED",
                    "QA read requires the unchanged foreground target; no recovery attempted",
                    "foreign-front",
                )
            }
        } else if (edgeApp == null && appPackage != null && command in setOf(
                "snapshot", "findText", "tap", "press", "type", "fill",
                "longPress", "drag", "swipe", "scroll", "pinch",
            )
        ) {
            foreground(appPackage)
        }

        if (command == KeyboardHidePolicy.STATE_COMMAND && !cmd.optBoolean("qaReadOnly", false)) {
            return error("INVALID_ARGUMENT", "qaKeyboardState is a scoped QA read")
        }
        // GH #581: the recorded type target is only valid until the screen can
        // change under it — any verb other than the type/verify pair drops it.
        if (command !in setOf(
                "type", "fill", "verifyInput", "snapshot", "status", "isWindowUpdating", "screenshot",
                KeyboardHidePolicy.STATE_COMMAND,
            )
        ) {
            recordedTypeTarget = null
        }

        val data = inputRequest(edgeApp, command in INPUT_COMMANDS) { when (command) {
            // Fork A: QA reads take one live traversal of the windows; device tools keep the XML dump.
            "snapshot" -> if (cmd.optBoolean("qaReadOnly", false)) {
                if (cmd.has("labelProvenance")) {
                    qaLabelProvenance(appPackage!!, cmd)
                } else {
                    qaSnapshot(
                        appPackage!!,
                        if (cmd.has("platformPresence")) cmd.getInt("presenceBudgetMs") else null,
                        includeToast = cmd.optBoolean("includeToast", false),
                        listedSince = listedSince,
                        textPaint = cmd.optBoolean("textPaint", false),
                    )
                }
            } else {
                snapshot(appPackage)
            }
            "tap", "press" -> tap(cmd)
            "type", "fill" -> type(cmd)
            "verifyInput" -> verifyInput(cmd)
            "drag", "swipe", "scroll" -> drag(cmd)
            "screenshot" -> screenshot()
            "back" -> scopedBack()
            "dismissKeyboard", "keyboard" -> dismissKeyboard(appPackage)
            // Settle probe (#385): read-only window-gate, deliberately absent from
            // the foregrounding whitelist above — it must never steal foreground,
            // and it IS the settle primitive so it adds no sleep of its own.
            "isWindowUpdating" -> {
                val timeoutMs = cmd.optLong("timeoutMs", 500L).coerceIn(0L, 2_000L)
                JSONObject().put("updating", device.waitForWindowUpdate(appPackage, timeoutMs))
            }
            "longPress" -> longPress(cmd)
            "pinch" -> pinch(cmd)
            "systemAlertTap" -> systemAlertTap(cmd, appPackage)
            KeyboardHidePolicy.STATE_COMMAND -> keyboardState(cmd, appPackage!!)
            KeyboardHidePolicy.HIDE_COMMAND -> keyboardHide(cmd, appPackage)
            // GH #444: optString defaults missing text to "" and By.textContains("")
            // matches an arbitrary node — refuse malformed requests instead.
            "findText" -> {
                if (cmd.optString("text").isBlank()) {
                    return error("INVALID_ARGUMENT", "findText requires a non-blank 'text' argument")
                }
                findText(cmd)
            }
            // Story 14 (#407): read-only outcome probe — answers from the journal,
            // never touches the device.
            "status" -> {
                val id = cmd.optString("commandId")
                if (id.isBlank()) return error("INVALID_ARGUMENT", "status requires a non-blank 'commandId'")
                JSONObject(journal.statusData(id) { JSONObject(it) })
            }
            // Note: TS-side `device_find` is a snapshot-based orchestrator (mirrors iOS).
            // The runner exposes `findText` only as an opt-in fast-path for existence checks.
            else -> return error("UNSUPPORTED_COMMAND", "Unsupported Android runner command: $command")
        } }
        if (listed) {
            val earlier = ToastProbe.foundLate()
            if (earlier.isNotEmpty()) data.put("earlierToasts", JSONObject(earlier.mapValues { toastJson(it.value) }))
            toastBeside?.let { data.put("toast", toastJson(it())) }
        }

        return JSONObject().put("ok", true).put("data", data)
    }

    private inline fun <T> inputRequest(edgeApp: String?, input: Boolean, block: () -> T): T {
        if (!input) return block()
        synchronized(inputMonitor) {
            inputEdge.set(edgeApp?.let(::InputEdge))
            try {
                return block()
            } finally {
                inputEdge.remove()
            }
        }
    }

    // One window sample before an existing global input call; zero input only if this request sent none yet.
    private fun edgeBlocked(edge: InputEdge): Nothing = throw TypedRunnerException(
        "QA_FRONT_BLOCKED",
        "QA_FRONT_BLOCKED",
        if (edge.attempted) MutationDisposition.POSSIBLE else MutationDisposition.NONE,
    )

    private fun guardTouch(region: QaHierarchy.Bounds?) {
        val edge = inputEdge.get() ?: return
        if (!AndroidInputFront.allowsTouchInput(inputWindows(), edge.app, region)) edgeBlocked(edge)
        edge.attempted = true
    }

    private fun guardPoint(x: Int, y: Int) = guardTouch(QaHierarchy.Bounds(x, y, x + 1, y + 1))

    private fun guardKey() {
        val edge = inputEdge.get() ?: return
        if (!AndroidInputFront.allowsKeyInput(inputWindows(), edge.app)) edgeBlocked(edge)
        edge.attempted = true
    }

    // A node action reaches the bound node itself, so only that node's own window must be the app's.
    private fun guardNode(node: AccessibilityNodeInfo) {
        val edge = inputEdge.get() ?: return
        val window = node.window
        if (window == null || window.type != AccessibilityWindowInfo.TYPE_APPLICATION ||
            window.root?.packageName?.toString() != edge.app || node.packageName?.toString() != edge.app
        ) edgeBlocked(edge)
        edge.attempted = true
    }

    private fun inputWindows(): List<AndroidInputFront.Window> {
        val automation = instrumentation.uiAutomation
        val sampled = if (Build.VERSION.SDK_INT >= 30) {
            val all = automation.windowsOnAllDisplays
            (0 until all.size()).flatMap { index -> all.valueAt(index).map { all.keyAt(index) to it } }
        } else {
            automation.windows.map { Display.DEFAULT_DISPLAY to it }
        }
        return sampled.map { (display, info) ->
            val bounds = Rect().also { info.getBoundsInScreen(it) }
            AndroidInputFront.Window(
                owner = info.root?.packageName?.toString(),
                layer = info.layer,
                focused = info.isFocused,
                application = info.type == AccessibilityWindowInfo.TYPE_APPLICATION,
                defaultDisplay = display == Display.DEFAULT_DISPLAY,
                bounds = QaHierarchy.Bounds(bounds.left, bounds.top, bounds.right, bounds.bottom),
                ordinaryKeyboard = info.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD,
            )
        }
    }

    fun playProtectDecline(token: String, budgetMs: Int, accepting: () -> Boolean): PlayProtectDecline.Result {
        val deadline = SystemClock.uptimeMillis() + budgetMs
        val thread = Thread.currentThread()
        synchronized(inputMonitor) {
            return decline.run(
                token,
                deadline,
                alive = { accepting() && !thread.isInterrupted },
                prove = { proveDecline(deadline) },
                focus = ::readFocus,
                sleep = SystemClock::sleep,
            )
        }
    }

    // Outside the input edge a Back stays UiDevice's. Under it any idle wait comes first, then the accessibility
    // sample and WindowManager's focus must both name the app before key-down, which follows with no further wait.
    // A later focus switch can still take the key: only app-bound delivery could rule that out.
    private fun scopedBack(): JSONObject {
        val edge = inputEdge.get() ?: return JSONObject().put("pressed", gate.counted(Primitive.BACK) { device.pressBack() })
        device.waitForIdle()
        val sampledAt = SystemClock.uptimeMillis()
        val accessibility = try {
            AndroidInputFront.keyOwner(inputWindows(), edge.app)
        } catch (e: Exception) {
            AndroidInputFront.KeyOwner.UNKNOWN
        }
        val deadline = SystemClock.uptimeMillis() + BACK_FOCUS_READ_MS
        val focus = try {
            readFocus(deadline)
        } catch (e: Exception) {
            null
        }
        val windowManager = if (SystemClock.uptimeMillis() < deadline) {
            AndroidInputFront.keyOwner(focus, edge.app)
        } else {
            AndroidInputFront.KeyOwner.UNKNOWN
        }
        val guard = JSONObject()
            .put("v", 1)
            .put("scoped", true)
            .put("sampledAtMs", sampledAt)
            .put("accessibility", accessibility.wire)
            .put("windowManager", windowManager.wire)
        if (!AndroidInputFront.allowsBack(accessibility, windowManager)) {
            throw BackGuardRefusal(guard, if (edge.attempted) MutationDisposition.POSSIBLE else MutationDisposition.NONE)
        }
        edge.attempted = true
        val keyAt = SystemClock.uptimeMillis()
        guard.put("keyAtMs", keyAt)
        return JSONObject().put("pressed", sendKey(KeyEvent.KEYCODE_BACK, 0, keyAt)).put("backGuard", guard)
    }

    private fun readFocus(until: Long): PlayProtectPrompt.Focus? {
        val fd = instrumentation.uiAutomation.executeShellCommand(FOCUS_DUMP)
        return ParcelFileDescriptor.AutoCloseInputStream(fd).use { stream ->
            PlayProtectPrompt.readFocusLine(stream, until, SystemClock::uptimeMillis, SystemClock::sleep)
        }?.let(PlayProtectPrompt::focus)
    }

    // Strict copy of the focused prompt window: only the fixed labels survive, other text is one sentinel.
    private fun proveDecline(deadline: Long): PlayProtectDecline.BoundDecline? {
        val window = instrumentation.uiAutomation.windows.singleOrNull { it.isFocused } ?: return null
        if (window.type != AccessibilityWindowInfo.TYPE_APPLICATION) return null
        if (Build.VERSION.SDK_INT >= 30 && window.displayId != Display.DEFAULT_DISPLAY) return null
        val rootNode = window.root ?: return null
        if (rootNode.packageName?.toString() != PlayProtectPrompt.OWNER) return null
        val handles = HashMap<List<Int>, AccessibilityNodeInfo>()
        var count = 0
        var label: AccessibilityNodeInfo? = null
        fun copy(node: AccessibilityNodeInfo, path: List<Int>): QaHierarchy.RawNode? {
            if (++count > PlayProtectPrompt.MAX_NODES || path.size > PlayProtectPrompt.MAX_DEPTH) return null
            if (SystemClock.uptimeMillis() >= deadline || node.childCount > PlayProtectPrompt.MAX_NODES - count) return null
            handles[path] = node
            val raw = node.text?.toString()
            if (raw in PlayProtectPrompt.DECLINE_LABELS) label = node
            val children = ArrayList<QaHierarchy.RawNode?>(node.childCount)
            for (index in 0 until node.childCount) {
                children.add(copy(node.getChild(index) ?: return null, path + index) ?: return null)
            }
            val bounds = Rect().also { node.getBoundsInScreen(it) }
            return QaHierarchy.RawNode(
                className = null,
                text = when {
                    raw.isNullOrEmpty() -> null
                    raw in PlayProtectPrompt.DECLINE_LABELS || raw in PlayProtectPrompt.SEND_LABELS -> raw
                    else -> OTHER_LABEL
                },
                contentDescription = null,
                viewIdResourceName = null,
                packageName = node.packageName?.toString(),
                bounds = QaHierarchy.Bounds(bounds.left, bounds.top, bounds.right, bounds.bottom),
                enabled = node.isEnabled,
                visibleToUser = node.isVisibleToUser,
                selected = false,
                checked = false,
                password = false,
                heading = false,
                children = children,
                clickable = node.isClickable,
            )
        }
        val target = PlayProtectPrompt.declineTarget(copy(rootNode, emptyList()) ?: return null) ?: return null
        val control = handles[target.path] ?: return null
        val labelNode = label ?: return null
        val labelText = labelNode.text?.toString()
        val windowId = window.id
        return PlayProtectDecline.BoundDecline(
            refresh = {
                control.refresh() && labelNode.refresh() && control.windowId == windowId &&
                    control.window?.isFocused == true &&
                    control.packageName?.toString() == PlayProtectPrompt.OWNER &&
                    control.isEnabled && control.isVisibleToUser && control.isClickable &&
                    labelNode.isVisibleToUser && labelNode.text?.toString() == labelText
            },
            click = { gate.counted(Primitive.DECLINE) { control.performAction(AccessibilityNodeInfo.ACTION_CLICK) } },
        )
    }

    private fun dismissKeyboard(appPackage: String?): JSONObject {
        var baseline: Pair<List<Int>, List<QaHierarchy.QaNode>>? = null
        fun screen(): Pair<List<Int>, List<QaHierarchy.QaNode>>? {
            if (appPackage == null) return null
            val read = enumerateQa(appPackage, null) ?: return null
            val front = QaHierarchy.front(read.windows, appPackage) as? QaHierarchy.Front.App ?: return null
            if (read.exhausted || read.assembled.truncated || read.assembled.droppedNodes != 0) return null
            return front.windows.map { it.id } to KeyboardGuard.screenContent(read.assembled.nodes)
        }
        var edgeRefusal: TypedRunnerException? = null
        val result = try {
            KeyboardGuard.dismiss(
                shown = { KeyboardGuard.inputShown(device.executeShellCommand("dumpsys input_method")) },
                sameScreen = {
                    val current = screen()
                    if (baseline == null) baseline = current
                    current != null && current == baseline
                },
                pressBack = {
                    try {
                        guardKey()
                        gate.counted(Primitive.DISMISS) { device.pressBack() }
                    } catch (e: TypedRunnerException) {
                        edgeRefusal = e
                        false
                    }
                },
                now = { SystemClock.uptimeMillis() },
                sleep = { SystemClock.sleep(it) },
            )
        } catch (e: KeyboardGuard.DismissRefused) {
            edgeRefusal?.let { throw it }
            throw TypedRunnerException(
                e.code,
                "Keyboard dismissal could not prove an unchanged foreground screen and hidden input method",
                if (e.backAttempted) MutationDisposition.POSSIBLE else MutationDisposition.NONE,
            )
        }
        return JSONObject().put("wasVisible", result.wasVisible).put("dismissed", result.dismissed).put("visible", false)
    }

    private fun foreground(appPackage: String) {
        // GH #378: `currentPackageName` reports the IME/launcher package during
        // keyboard transitions, so the old equality-only fast-path missed and fired
        // a relaunch intent + a ~10s `By.pkg` wait that itself stalled behind the IME
        // window — breaching the client's 10s HTTP budget with the work already done.
        // An application window of the package existing is the robust "already
        // foreground" signal (not fooled by an IME/system window on top); only a
        // confirmed cold state warrants the relaunch.
        if (isPackageForeground(appPackage) || device.currentPackageName == appPackage) return
        val context = instrumentation.targetContext
        val intent = context.packageManager.getLaunchIntentForPackage(appPackage)
            ?: throw IllegalStateException("No launch intent for package $appPackage")
        intent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
        gate.counted(Primitive.START) { context.startActivity(intent) }
        val ready = device.wait(Until.hasObject(By.pkg(appPackage)), FOREGROUND_READY_TIMEOUT_MS)
        if (!ready) {
            throw IllegalStateException("Package $appPackage did not foreground within ${FOREGROUND_READY_TIMEOUT_MS}ms")
        }
    }

    // GH #378: windows-based foreground probe. FLAG_RETRIEVE_INTERACTIVE_WINDOWS
    // (set in init) makes the app's own application window visible in the list even
    // while an IME window sits on top; the pure decision lives in ForegroundGate.
    private fun isPackageForeground(appPackage: String): Boolean {
        val windows = instrumentation.uiAutomation.windows.map {
            ForegroundGate.WindowSignature(it.type, it.root?.packageName?.toString())
        }
        return ForegroundGate.hasForegroundWindow(
            windows,
            appPackage,
            AccessibilityWindowInfo.TYPE_APPLICATION,
        )
    }

    private fun snapshot(appPackage: String?): JSONObject {
        if (appPackage != null) {
            val accessible = device.wait(Until.hasObject(By.pkg(appPackage)), 10_000)
            if (!accessible) {
                throw AccessibilityUnavailableException(
                    "App $appPackage is foreground but absent from UIAutomator accessibility after 10000ms; restart the qaren-android-runner session or fix the app's accessibility exposure"
                )
            }
        }

        // The runner reads the windows itself: UiDevice.dumpWindowHierarchy logs
        // every off-screen child with its text. This keeps that dump's roots,
        // pre-order, visible-children rule, bounds and node fields.
        device.waitForIdle()
        val roots = windowRoots()
        val display = Rect(0, 0, device.displayWidth, device.displayHeight)
        val nodes = JSONArray()
        var normalizationDroppedNodes = 0

        fun visit(node: AccessibilityNodeInfo) {
            // The dump wrote bounds as Rect.toShortString() and the parser
            // dropped what it could not read back (negative coordinates).
            val bounds = parseBounds(visibleBoundsInScreen(node, display, trimScrollableParent = false).toShortString())
            if (bounds != null) {
                nodes.put(snapshotNode(node, nodes.length(), bounds))
            } else {
                normalizationDroppedNodes += 1
            }
            for (index in 0 until node.childCount) {
                val child = node.getChild(index) ?: continue
                if (child.isVisibleToUser) visit(child)
                child.recycle()
            }
        }
        roots.forEach { visit(it) }

        return JSONObject()
            .put("nodes", nodes)
            .put("truncated", false)
            .put("normalizationDroppedNodes", normalizationDroppedNodes)
    }

    // The source-free scalar baseline of the last complete QA read, which provenance compares against.
    private val baselineLock = Any()
    private var qaSnapshotGeneration = 0
    private var qaSnapshotNodes: List<QaHierarchy.QaNode> = emptyList()

    private fun reserveGeneration(): Int = synchronized(baselineLock) {
        qaSnapshotGeneration += 1
        qaSnapshotNodes = emptyList()
        qaSnapshotGeneration
    }

    private fun publishBaseline(generation: Int, nodes: List<QaHierarchy.QaNode>) {
        val sourceFree = nodes.map { it.copy(source = null) }
        synchronized(baselineLock) {
            if (qaSnapshotGeneration == generation) qaSnapshotNodes = sourceFree
        }
    }

    private fun pinnedBaseline(): Pair<Int, List<QaHierarchy.QaNode>> =
        synchronized(baselineLock) { qaSnapshotGeneration to qaSnapshotNodes }

    private fun baselineCurrent(generation: Int, nodes: List<QaHierarchy.QaNode>): Boolean =
        synchronized(baselineLock) { qaSnapshotGeneration == generation && qaSnapshotNodes === nodes }

    private fun sampleAllowance(deadlineUptimeMs: Long?) = QaHierarchy.SampleAllowance(
        QaHierarchy.SampleAllowance.TOTAL_MS * 1_000_000L,
        sampleNanoTime,
        SystemClock::uptimeMillis,
        deadlineUptimeMs,
    )

    private fun qaLabelProvenance(appPackage: String, cmd: JSONObject): JSONObject {
        val result = JSONObject()
        val started = SystemClock.uptimeMillis()
        val budget = cmd.optInt("presenceBudgetMs", 0)
        val directLabelIndices = linkedSetOf<Int>()
        val diagnostic = JSONObject().put("sampleCount", 0).put("nodeIndex", JSONObject.NULL)
            .put("fieldMask", 0).put("deadlineExpired", false).put("outcome", "unavailable")
        fun finish(outcome: String): JSONObject {
            val expired = SystemClock.uptimeMillis() - started >= budget
            diagnostic.put("directLabelIndices", JSONArray(directLabelIndices.toList()))
                .put("deadlineExpired", expired).put("outcome", if (expired && outcome in listOf("available", "unavailable")) "deadline" else outcome)
            if (expired) result.remove("labelProvenance")
            return result.put("labelProvenanceDiagnostics", diagnostic)
        }
        val requested = cmd.optJSONArray("labelProvenance") ?: return finish("baseline-unavailable")
        val indices = (0 until requested.length()).map { requested.optInt(it, -1) }
        val (generation, pinned) = pinnedBaseline()
        if (!cmd.optBoolean("platformPresence") || cmd.optInt("snapshotGeneration", -1) != generation ||
            indices.isEmpty() || indices.size > 64 || indices.distinct().size != indices.size ||
            indices.any { it !in pinned.indices }) return finish("baseline-unavailable")
        // Authority holds only while the baseline it compared against is still the current one.
        fun authority(outcome: String): JSONObject {
            if (baselineCurrent(generation, pinned)) return finish(outcome)
            result.remove("labelProvenance")
            return finish("baseline-unavailable")
        }
        val baseline = indices.map { pinned[it] }
        val allowance = sampleAllowance(started + budget)
        // Owned copies of each requested sampled leaf and its traversal parent, held until comparison ends.
        val identities = mutableMapOf<Int, Pair<AccessibilityNodeInfo, AccessibilityNodeInfo>>()
        var sampledIndices: Set<Int>? = null
        var previous: List<QaHierarchy.QaNode>? = null
        var previousSources: List<String>? = null
        try {
            while (SystemClock.uptimeMillis() - started < budget) {
                val handles = mutableListOf<AccessibilityNodeInfo>()
                try {
                    beforeQaReadStage?.invoke("provenance-enumeration")
                    val enumerated = enumerateQa(appPackage, handles, allowance) ?: return finish("read-unavailable")
                    val (windows, assembled, exhausted) = enumerated
                    diagnostic.put("sampleCount", diagnostic.getInt("sampleCount") + 1)
                    if (!assembled.eligible || assembled.truncated || exhausted || enumerated.sampleFailed ||
                        assembled.droppedNodes != 0 ||
                        indices.any { it !in assembled.nodes.indices }) return finish("enumeration-incomplete")
                    val selected = indices.map { assembled.nodes[it] }
                    val sampled = indices.filter { assembled.nodes[it].source?.sampled == true }.toSet()
                    if (sampledIndices != null && sampled != sampledIndices) return finish("identity-mismatch")
                    sampledIndices = sampled
                    for (index in sampled) {
                        val source = assembled.nodes[index].source!!
                        val leaf = source.handle as AccessibilityNodeInfo
                        val parent = source.sampledParent as AccessibilityNodeInfo
                        val held = identities[index]
                        if (held == null) {
                            @Suppress("DEPRECATION")
                            identities[index] = AccessibilityNodeInfo.obtain(leaf) to AccessibilityNodeInfo.obtain(parent)
                        } else if (held.first != leaf || held.second != parent) {
                            return finish("identity-mismatch")
                        }
                    }
                    val pass = PresencePass(appPackage, generation, started, budget,
                        windows, assembled, exhausted, indices.toSet(), allowance = allowance).run()
                    if (pass.invalidated) return finish("identity-mismatch")
                    val sources = indices.map { pass.node(it).optString("labelSource") }
                    indices.forEachIndexed { offset, index -> if (sources[offset] == "direct") directLabelIndices.add(index) }
                    val observed = indices.all { pass.node(it).optString("status") == "observed" }
                    val comparison = if (PresenceRules.sameEnumeration(baseline, selected)) previous else baseline
                    comparison?.indices?.firstOrNull { !PresenceRules.sameEnumeration(listOf(comparison[it]), listOf(selected[it])) }?.let { offset ->
                        diagnostic.put("nodeIndex", indices[offset]).put("fieldMask", candidateFieldMask(comparison[offset], selected[offset]))
                    }
                    previousSources?.indices?.firstOrNull { previousSources?.get(it) != sources[it] }?.let { offset ->
                        val mask = if (diagnostic.optInt("nodeIndex", -1) == indices[offset]) diagnostic.getInt("fieldMask") else 0
                        diagnostic.put("nodeIndex", indices[offset]).put("fieldMask", mask or 256)
                    }
                    if (!PresenceRules.sameEnumeration(baseline, selected) ||
                        (previous != null && !PresenceRules.sameEnumeration(previous, selected))) return finish("identity-mismatch")
                    if (previousSources != null && previousSources != sources) return finish("source-changed")
                    if (!observed) {
                        val node = indices.first { pass.node(it).optString("status") != "observed" }
                        diagnostic.put("nodeIndex", node)
                        val reason = pass.node(node).optString("unknownReason")
                        val failure = pass.capture().optJSONObject("diagnostics")?.optJSONObject("failure")?.optString("reason")
                        return finish(if (reason.isNotEmpty()) reason else if (failure == "deadline") "deadline" else "observation-unavailable")
                    }
                    if (previous != null && previousSources == sources) {
                        result.put("labelProvenance", JSONArray().apply {
                            indices.forEachIndexed { offset, index -> put(JSONObject().put("index", index).put("labelSource", sources[offset])) }
                        })
                        return authority("available")
                    }
                    previous = selected.map { it.copy(source = null) }
                    previousSources = sources
                } finally {
                    if (Build.VERSION.SDK_INT < 33) handles.forEach { it.recycle() }
                }
                val remaining = budget - (SystemClock.uptimeMillis() - started)
                if (remaining <= 0) break
                SystemClock.sleep(minOf(100L, remaining))
            }
        } finally {
            if (Build.VERSION.SDK_INT < 33) identities.values.forEach { (leaf, parent) -> leaf.recycle(); parent.recycle() }
        }
        if (previous == null || diagnostic.getInt("fieldMask") != 0) return finish("deadline")
        for (index in indices) {
            var child = index
            var parent = pinned[child].parentIndex
            while (parent != null && parent in 0 until child) {
                if (parent in directLabelIndices) return finish("deadline")
                child = parent
                parent = pinned[child].parentIndex
            }
        }
        return authority("deadline-clean")
    }

    private fun candidateFieldMask(a: QaHierarchy.QaNode, b: QaHierarchy.QaNode): Int {
        var mask = 0
        if (a.type != b.type) mask = mask or 1
        if (a.identifier != b.identifier) mask = mask or 2
        if (a.label != b.label) mask = mask or 4
        if (a.rect != b.rect) mask = mask or 16
        if (a.enabled != b.enabled) mask = mask or 32
        if (a.depth != b.depth) mask = mask or 64
        if (a.parentIndex != b.parentIndex) mask = mask or 128
        if (a.selected != b.selected) mask = mask or 512
        if (a.secure != b.secure) mask = mask or 1024
        if (a.editable != b.editable) mask = mask or 2048
        if (a.visibleToUser != b.visibleToUser) mask = mask or 4096
        if (a.clickable != b.clickable) mask = mask or 8192
        return mask
    }

    // presenceBudgetMs: when set, the A11Y_PRESENCE_V2 pass runs after enumeration within that budget.
    // textPaint: only the core knows whether the run withholds screenshots, so a read that does not ask takes none.
    private fun qaSnapshot(
        appPackage: String,
        presenceBudgetMs: Int?,
        includeToast: Boolean = false,
        listedSince: Long? = null,
        textPaint: Boolean = false,
    ): JSONObject {
        val started = SystemClock.uptimeMillis()
        val generation = reserveGeneration()
        val deadline = started + 10_000
        dropCachedNodes()
        val handles = if (presenceBudgetMs != null) mutableListOf<AccessibilityNodeInfo>() else null
        val allowance = sampleAllowance(presenceBudgetMs?.let { started + it })
        try {
            // One window list per attempt, for both the wait and the read: with two, a prompt that opens in
            // between leaves the second one without the app and fails the read before the wait is over.
            var enumerated = enumerateQa(appPackage, handles, allowance)
            while (enumerated == null && SystemClock.uptimeMillis() < deadline) {
                SystemClock.sleep(100)
                enumerated = enumerateQa(appPackage, handles, allowance)
            }
            if (enumerated == null) {
                throw AccessibilityUnavailableException(
                    "App $appPackage is foreground but absent from UIAutomator accessibility after 10000ms; restart the qaren-android-runner session or fix the app's accessibility exposure"
                )
            }
            val (windows, assembled, exhausted, sampleFailed) = enumerated
            val presence = presenceBudgetMs?.let {
                PresencePass(appPackage, generation, started, it, windows, assembled, exhausted,
                    sampleFailed = sampleFailed, allowance = allowance).run()
            }
            // A contradicted sample withholds the first tree; either way the generation grants no authority.
            val withheld = presence?.invalidated == true
            val fresh = presence?.requiresFreshGeneration == true
            val complete = !fresh && !sampleFailed && !exhausted && !assembled.truncated && assembled.droppedNodes == 0
            if (complete) publishBaseline(generation, assembled.nodes)
            // A password field can be among the nodes an incomplete read lost.
            val words = wordsShown(appPackage, windows, assembled.nodes, allowed = textPaint && complete)
            val nodes = JSONArray()
            if (!withheld) {
                assembled.nodes.forEachIndexed { index, node ->
                    val json = qaNodeJson(node)
                    presence?.let { json.put("presence", it.node(index)) }
                    words.painted[index]?.let { json.put("textPainted", it) }
                    nodes.put(json)
                }
            }
            return JSONObject()
                .put("nodes", nodes)
                .put("truncated", assembled.truncated || exhausted)
                .put("normalizationDroppedNodes", assembled.droppedNodes)
                .put("snapshotGeneration", generation)
                .put("pointScale", instrumentation.targetContext.resources.displayMetrics.density.toDouble())
                .apply {
                    if (includeToast) {
                        val waited = ToastProbe.waited(appPackage, listedSince, toastDump)
                        put("toast", toastJson(waited.toast))
                        if (waited.stale) put("toastStale", true)
                    }
                    QaHierarchy.statusBarBottom(windows, appPackage, displayBounds())?.let { put("statusBarBottom", it) }
                    if (fresh) put("requiresFreshGeneration", true) else put("keyboardVisible", assembled.keyboardVisible)
                    val alertIndex = if (presence == null) assembled.appAlertWindowIndex else presence.appAlertWindowIndex()
                    if (complete) alertIndex?.let { put("appAlertWindowIndex", it) }
                    if (complete) {
                        (QaHierarchy.front(windows, appPackage) as? QaHierarchy.Front.App)
                            ?.let { QaHierarchy.focusedTop(it) }
                            ?.let { put("focusedWindowId", it.id) }
                    }
                    presence?.let { put("presenceCapture", it.capture()) }
                    words.missed?.let { put("paintMissed", it.wire) }
                }
        } finally {
            if (Build.VERSION.SDK_INT < 33) handles?.forEach { it.recycle() }
        }
    }

    // QA_TEXT_PAINT_V1: which of the app's words the screen shows. The picture stays in this process's memory.
    private fun wordsShown(
        appPackage: String,
        windows: List<QaHierarchy.RawWindow>,
        nodes: List<QaHierarchy.QaNode>,
        allowed: Boolean,
    ): PaintedCover.Words {
        val app = QaHierarchy.front(windows, appPackage) is QaHierarchy.Front.App
        val layers = windows.associate { it.id to it.layer }
        val again by lazy {
            dropCachedNodes()
            enumerateQa(appPackage, null)?.assembled?.nodes.orEmpty()
        }
        return PaintedCover.wordsShown(
            nodes.map { node ->
                PaintedCover.Node(
                    // The synthetic root holds every window; below it each window is a tree of its own.
                    parent = node.parentIndex?.takeIf { it != 0 },
                    rect = node.rect,
                    visible = node.visibleToUser,
                    content = PaintedCover.contentOf(node.type, node.source?.text),
                    whole = node.source?.whole ?: true,
                    password = node.secure,
                )
            },
            displayBounds(),
            instrumentation.targetContext.resources.displayMetrics.density,
            allowed = allowed && app,
            inFront = { index ->
                val own = layers[nodes[index].windowId]
                windows.filter { own == null || it.layer > own }.map { it.bounds }
            },
            statusBar = ::statusBarPlace,
            frameAfter = { index ->
                val node = nodes[index]
                again.getOrNull(index)
                    ?.takeIf { it.type == node.type && it.identifier == node.identifier && it.label == node.label }
                    ?.rect
            },
            capture = ::screenPixels,
        )
    }

    // The window manager answers this from its own state, so it holds while System UI stands still and Android lists no
    // window for its bar. Android 10 and earlier give insets only to a process with a window; they lay the bar out from
    // this system size, which does not tell a hidden bar from a shown one.
    internal fun statusBarPlace(): Int? = try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val manager = instrumentation.context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
            manager.maximumWindowMetrics.windowInsets.getInsets(WindowInsets.Type.statusBars()).top
        } else {
            val resources = instrumentation.context.resources
            resources.getIdentifier("status_bar_height", "dimen", "android")
                .takeIf { it != 0 }?.let(resources::getDimensionPixelSize)
        }
    } catch (e: RuntimeException) {
        null
    }

    // Android refreshes a cached node only when the app sends an accessibility event for it. React Native
    // sends none when a testID changes, so a cached read can keep the old one. Dropping the cache only when
    // a testID is missing is not enough: the old one still matches, on a control that no longer has it.
    // Below API 34, setting the service info again is the only public call that drops the cache.
    private fun dropCachedNodes() {
        val automation = instrumentation.uiAutomation
        if (Build.VERSION.SDK_INT >= 34) {
            automation.clearCache()
        } else {
            automation.serviceInfo?.let { automation.serviceInfo = it }
        }
    }

    // Instrumented tests replace the child read to hand the traversal an owned handle they hold.
    internal var childGetter: (AccessibilityNodeInfo, Int) -> AccessibilityNodeInfo? = { parent, index -> parent.getChild(index) }
    internal var beforeQaReadStage: ((String) -> Unit)? = null
    internal var sampleNanoTime: () -> Long = System::nanoTime
    // Instrumented tests replace it to count the reads and to hold one open.
    internal var toastDump: () -> InputStream = {
        ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand(NOTIFICATION_DUMP))
    }

    private fun toastJson(state: ToastProbe.State): JSONObject = when (state) {
        ToastProbe.State.Absent -> JSONObject().put("state", "absent")
        is ToastProbe.State.Shown -> JSONObject()
            .put("state", "shown")
            .put("text", state.text)
            .apply {
                if (state.queuedTexts.isNotEmpty()) put("queuedTexts", JSONArray(state.queuedTexts))
                if (state.queuedUnreadable) put("queuedUnreadable", true)
            }
        is ToastProbe.State.Pending -> JSONObject()
            .put("state", "pending")
            .put("text", state.text)
            .apply {
                if (state.queuedTexts.isNotEmpty()) put("queuedTexts", JSONArray(state.queuedTexts))
                if (state.queuedUnreadable) put("queuedUnreadable", true)
            }
        is ToastProbe.State.Unreadable -> JSONObject()
            .put("state", "unreadable")
            .put("reason", state.reason.wire)
    }

    private val liveTree = object : QaHierarchy.LiveTree<AccessibilityNodeInfo> {
        override fun childCount(node: AccessibilityNodeInfo): Int = node.childCount
        override fun child(parent: AccessibilityNodeInfo, index: Int): AccessibilityNodeInfo? = childGetter(parent, index)
        override fun shape(node: AccessibilityNodeInfo) = QaHierarchy.LeafShape(
            packageName = node.packageName?.toString(),
            windowId = node.windowId,
            className = node.className?.toString(),
            resourceName = node.viewIdResourceName,
            childCount = node.childCount,
            visibleToUser = node.isVisibleToUser,
            editable = node.isEditable,
            password = node.isPassword,
        )
        override fun refreshedCopy(node: AccessibilityNodeInfo): AccessibilityNodeInfo? {
            @Suppress("DEPRECATION")
            val copy = AccessibilityNodeInfo.obtain(node)
            val refreshed = try {
                copy.refresh()
            } catch (e: RuntimeException) {
                false
            }
            if (refreshed) return copy
            release(copy)
            return null
        }
        override fun parent(node: AccessibilityNodeInfo): AccessibilityNodeInfo? = node.parent
        override fun sameSource(a: AccessibilityNodeInfo, b: AccessibilityNodeInfo): Boolean = a == b
        override fun raw(
            node: AccessibilityNodeInfo,
            children: List<QaHierarchy.RawNode?>,
            handle: AccessibilityNodeInfo?,
        ): QaHierarchy.RawNode = rawNode(node, children, handle)
        override fun release(node: AccessibilityNodeInfo) {
            @Suppress("DEPRECATION")
            if (Build.VERSION.SDK_INT < 33) node.recycle()
        }
    }

    // One live traversal of the front windows; with handles, every live node is kept for the presence pass.
    private fun enumerateQa(
        appPackage: String,
        handles: MutableList<AccessibilityNodeInfo>?,
        allowance: QaHierarchy.SampleAllowance? = null,
    ): QaHierarchy.Enumerated? {
        val live = instrumentation.uiAutomation.windows.map { info ->
            val root = info.root
            rawWindow(info, root?.packageName?.toString()) to root
        }
        return QaHierarchy.enumerate(live, appPackage, displayBounds(), liveTree, handles, allowance)
    }

    /**
     * The A11Y_PRESENCE_V2 pass over one QA enumeration: initial eligibility, per-node
     * observation, final eligibility and revalidation, each read checked against the budget.
     * Any failure leaves the capture incomplete and every node unknown.
     */
    private inner class PresencePass(
        private val appPackage: String,
        private val generation: Int,
        private val started: Long,
        private val budgetMs: Int,
        private val windows: List<QaHierarchy.RawWindow>,
        private val assembled: QaHierarchy.Assembled,
        private val exhausted: Boolean,
        private val candidateIndices: Set<Int>? = null,
        private val sampleFailed: Boolean = false,
        private val allowance: QaHierarchy.SampleAllowance? = null,
    ) {
        private val captureId = "android-${java.util.UUID.randomUUID()}"
        private val phaseMs = JSONObject()
        private var failure: JSONObject? = null
        private var deadline: JSONObject? = null
        private var revalidatedAppAlert: Int? = null
        private var observations: List<PresenceRules.Observation> = emptyList()
        private var observedAt: LongArray = LongArray(0)
        private var ended = started

        private val sampled = assembled.nodes.any { it.source?.sampled == true }
        private val sampledWindows = assembled.nodes.filter { it.source?.sampled == true }.mapNotNull { it.windowId }.toSet()

        // A later live read contradicted a sampled leaf: the first tree must not be published.
        var invalidated = false
            private set

        // A sampled tree that this pass could not certify: the next read must be a fresh generation.
        var requiresFreshGeneration = false
            private set

        private fun invalidate(phase: String, reason: String) {
            if (failure == null) {
                invalidated = true
                requiresFreshGeneration = true
            }
            fail(phase, reason)
        }

        private fun uncertified(phase: String, reason: String) {
            if (failure == null && sampled) requiresFreshGeneration = true
            fail(phase, reason)
        }

        private fun expired(phase: String, read: String): Boolean {
            if (SystemClock.uptimeMillis() - started < budgetMs) return false
            fail(phase, "deadline")
            deadline = JSONObject().put("phase", phase).put("read", read).put("edge", "before")
            return true
        }

        private fun fail(phase: String, reason: String) {
            if (failure == null) failure = JSONObject().put("phase", phase).put("reason", reason)
        }

        private inline fun phase(name: String, block: () -> Unit) {
            val at = SystemClock.uptimeMillis()
            if (failure == null) {
                beforeQaReadStage?.invoke(name)
                block()
            }
            phaseMs.put(name, SystemClock.uptimeMillis() - at)
        }

        private fun eligible(assembled: QaHierarchy.Assembled): Boolean =
            assembled.eligible && !assembled.truncated && !exhausted && !sampleFailed && isPackageForeground(appPackage)

        fun run(): PresencePass {
            val nodes = assembled.nodes
            val labelSources = PresenceRules.labelSources(nodes)
            observations = labelSources.map { PresenceRules.Observation(false, it) }
            observedAt = LongArray(nodes.size)
            phase("initial-eligibility") { if (!eligible(assembled)) fail("initial-eligibility", "ineligible") }
            phase("observation") {
                val groups = PresenceRules.descriptorGroups(nodes)
                val keyboard = nodes.firstOrNull { it.type == "Keyboard" && it.source == null }?.rect
                observations = nodes.mapIndexed { index, node ->
                    if (candidateIndices != null && index !in candidateIndices) return@mapIndexed observations[index]
                    if (failure != null || expired("observation", "observation")) return@mapIndexed observations[index]
                    PresenceRules.observe(node, labelSources[index], groups[index], keyboard) { live(nodes, index) }
                        .also { if (it.observed) observedAt[index] = SystemClock.uptimeMillis() }
                }
            }
            phase("final-eligibility") {
                if (!expired("final-eligibility", "app-state")) {
                    val listed = liveWindows()
                    val again = QaHierarchy.front(listed, appPackage)
                    val same = again is QaHierarchy.Front.App &&
                        again.windows.map { it.id } == windows.filter { it.root != null }.map { it.id }
                    if (!same || !isPackageForeground(appPackage)) {
                        if (sampledWindows.any { id -> listed.none { it.id == id } }) {
                            invalidate("final-eligibility", "ineligible")
                        } else {
                            uncertified("final-eligibility", "ineligible")
                        }
                    }
                }
            }
            phase("revalidation") {
                if (candidateIndices == null && !expired("revalidation", "revalidation")) {
                    val handles = mutableListOf<AccessibilityNodeInfo>()
                    try {
                        val again = enumerateQa(appPackage, handles, allowance)
                        val second = again?.takeUnless { it.exhausted || it.sampleFailed }?.assembled
                        val read = second?.let {
                            PresenceRules.compareSampled(nodes, it.nodes, !it.truncated && it.droppedNodes == 0)
                        } ?: PresenceRules.SampledRead.UNCERTIFIED
                        when {
                            read == PresenceRules.SampledRead.CONTRADICTED -> invalidate("revalidation", "enumeration-changed")
                            second == null || read == PresenceRules.SampledRead.UNCERTIFIED ||
                                !PresenceRules.sameEnumeration(nodes, second.nodes) ->
                                uncertified("revalidation", "enumeration-changed")
                            else -> revalidatedAppAlert = QaHierarchy.confirmedAppAlertWindow(assembled, second)
                        }
                    } finally {
                        if (Build.VERSION.SDK_INT < 33) handles.forEach { it.recycle() }
                    }
                }
            }
            ended = SystemClock.uptimeMillis()
            if (ended - started >= budgetMs) fail("finalization", "deadline")
            return this
        }

        // The refresh, hit check and re-read of one node; null when the live node cannot be refreshed.
        // A sampled leaf must also still be the same eligible leaf under its traversal parent, with the same evidence.
        private fun live(nodes: List<QaHierarchy.QaNode>, index: Int): PresenceRules.Live? {
            val initial = nodes[index]
            val source = initial.source
            val handle = source?.handle as? AccessibilityNodeInfo ?: return null
            val refreshed = try {
                handle.refresh()
            } catch (e: RuntimeException) {
                false
            }
            val read = when {
                !source.sampled -> PresenceRules.SampledRead.CONSISTENT
                !refreshed -> PresenceRules.SampledRead.UNCERTIFIED
                else -> try {
                    binding(handle, source, initial.windowId)
                } catch (e: RuntimeException) {
                    PresenceRules.SampledRead.UNCERTIFIED
                }
            }
            if (read == PresenceRules.SampledRead.CONTRADICTED) invalidate("observation", "read-unavailable")
            if (read == PresenceRules.SampledRead.UNCERTIFIED) uncertified("observation", "read-unavailable")
            if (!refreshed || read != PresenceRules.SampledRead.CONSISTENT) return null
            val hit = PresenceRules.hit(nodes, index, windows)
            val reread = try {
                QaHierarchy.node(rawNode(handle, emptyList(), null))
            } catch (e: RuntimeException) {
                null
            }
            if (source.sampled) {
                if (reread == null) {
                    uncertified("observation", "read-unavailable")
                } else if (!PresenceRules.sameProjection(initial, reread)) {
                    invalidate("observation", "read-unavailable")
                }
            }
            return PresenceRules.Live(hit, reread)
        }

        // A missing parent may be a read timeout; only another parent or a changed bound leaf contradicts it.
        private fun binding(handle: AccessibilityNodeInfo, source: QaHierarchy.RawNode, windowId: Int?): PresenceRules.SampledRead {
            if (windowId == null) return PresenceRules.SampledRead.UNCERTIFIED
            val parent = handle.parent ?: return PresenceRules.SampledRead.UNCERTIFIED
            try {
                if (parent != source.sampledParent) return PresenceRules.SampledRead.CONTRADICTED
            } finally {
                liveTree.release(parent)
            }
            val shape = liveTree.shape(handle)
            val same = QaHierarchy.refreshesLeaf(shape, appPackage, windowId) &&
                shape.className == source.className && shape.resourceName == source.viewIdResourceName
            return if (same) PresenceRules.SampledRead.CONSISTENT else PresenceRules.SampledRead.CONTRADICTED
        }

        fun appAlertWindowIndex(): Int? = revalidatedAppAlert.takeIf { failure == null }

        fun node(index: Int): JSONObject {
            val observation = observations[index]
            val complete = failure == null
            val json = JSONObject()
                .put("captureId", captureId)
                .put("generation", generation)
                .put("nodeIndex", index)
                .put("status", if (complete && observation.observed) "observed" else "unknown")
                .put("labelSource", observation.labelSource.wire)
            if (complete && observation.observed) json.put("observedUptimeMs", observedAt[index])
            if (complete || candidateIndices != null) observation.reason?.let { json.put("unknownReason", it.wire) }
            return json
        }

        fun capture(): JSONObject {
            val diagnostics = JSONObject().put("phaseMs", phaseMs)
            failure?.let { diagnostics.put("failure", it) }
            deadline?.let { diagnostics.put("deadline", it) }
            return JSONObject()
                .put("version", 2)
                .put("source", "android-a11y-live")
                .put("enumeration", "app-windows")
                .put("captureId", captureId)
                .put("appId", appPackage)
                .put("generation", generation)
                .put("startedUptimeMs", started)
                .put("endedUptimeMs", ended)
                .put("complete", failure == null)
                .put("appliedBudgetMs", budgetMs)
                .put("pointScale", instrumentation.targetContext.resources.displayMetrics.density.toDouble())
                .put("diagnostics", diagnostics)
        }
    }

    private fun rawNode(
        node: AccessibilityNodeInfo,
        children: List<QaHierarchy.RawNode?>,
        handle: AccessibilityNodeInfo?,
    ): QaHierarchy.RawNode {
        val bounds = Rect().also { node.getBoundsInScreen(it) }
        return QaHierarchy.RawNode(
            className = node.className?.toString(),
            text = node.text?.toString(),
            contentDescription = node.contentDescription?.toString(),
            viewIdResourceName = node.viewIdResourceName,
            packageName = node.packageName?.toString(),
            bounds = QaHierarchy.Bounds(bounds.left, bounds.top, bounds.right, bounds.bottom),
            enabled = node.isEnabled,
            visibleToUser = node.isVisibleToUser,
            selected = node.isSelected,
            checked = node.isChecked,
            password = node.isPassword,
            heading = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && node.isHeading,
            children = children,
            editable = node.isEditable,
            drawingOrder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) node.drawingOrder else null,
            clickable = node.isClickable,
            handle = handle,
            focused = node.isFocused,
            scrollable = node.isScrollable,
            whole = wholeOnScreen(node, bounds),
            textField = node.inputType != InputType.TYPE_NULL,
        )
    }

    private fun wholeOnScreen(node: AccessibilityNodeInfo, onScreen: Rect): Boolean {
        // The only size a node reports before its viewport clips it.
        @Suppress("DEPRECATION")
        val full = Rect().also { node.getBoundsInParent(it) }
        return onScreen.width() >= full.width() - 1 && onScreen.height() >= full.height() - 1
    }

    private fun rawWindow(info: AccessibilityWindowInfo, packageName: String?): QaHierarchy.RawWindow {
        val bounds = Rect().also { info.getBoundsInScreen(it) }
        val window = QaHierarchy.RawWindow(
            id = info.id,
            kind = when (info.type) {
                AccessibilityWindowInfo.TYPE_APPLICATION -> QaHierarchy.WindowKind.APPLICATION
                AccessibilityWindowInfo.TYPE_INPUT_METHOD -> QaHierarchy.WindowKind.INPUT_METHOD
                AccessibilityWindowInfo.TYPE_SYSTEM -> QaHierarchy.WindowKind.SYSTEM
                else -> QaHierarchy.WindowKind.OTHER
            },
            layer = info.layer,
            packageName = packageName,
            bounds = QaHierarchy.Bounds(bounds.left, bounds.top, bounds.right, bounds.bottom),
            focused = info.isFocused,
        )
        return window.copy(launcherBar = QaHierarchy.isLauncherBar(window, barLauncher, displayBounds()))
    }

    // SystemUI gives the navigation bar to the launcher named here. The home app is no proof: another
    // package can hold that role while this launcher still draws the bar.
    private val barLauncher: String? by lazy {
        val resources = instrumentation.context.resources
        val id = resources.getIdentifier("config_recentsComponentName", "string", "android")
        if (id == 0) null else ComponentName.unflattenFromString(resources.getString(id))?.packageName
    }

    private fun liveWindowsOrNull(): List<QaHierarchy.RawWindow>? =
        try {
            liveWindows()
        } catch (e: RuntimeException) {
            null
        }

    private fun imeStateNow(windows: List<QaHierarchy.RawWindow>?, app: String): QaHierarchy.ImeState {
        val windowState = QaHierarchy.imeState(windows, app)
        if (windowState == QaHierarchy.ImeState.UNKNOWN) return windowState
        val shown = try {
            KeyboardGuard.inputShown(device.executeShellCommand("dumpsys input_method"))
        } catch (e: Exception) {
            null
        }
        return KeyboardHidePolicy.corroborate(windowState, shown)
    }

    // The paired state read: the screen read's focused window must still be the app's focused top window.
    private fun keyboardState(cmd: JSONObject, app: String): JSONObject {
        val windowId = cmd.opt("windowId") as? Int
            ?: throw TypedRunnerException("INVALID_ARGUMENT", "qaKeyboardState needs the screen read's windowId", MutationDisposition.NONE)
        val windows = liveWindowsOrNull()
        if (windows != null && !KeyboardHidePolicy.sameFocusedWindow(windows, app, windowId)) {
            throw TypedRunnerException(
                KeyboardHidePolicy.CONTEXT_CHANGED,
                "the app's focused window changed since the screen read",
                MutationDisposition.NONE,
            )
        }
        return JSONObject().put("imeState", imeStateNow(windows, app).wire)
    }

    // Authored Hide: every refusal here is before anything acted, and says so.
    private fun keyboardHide(cmd: JSONObject, appPackage: String?): JSONObject {
        fun refuse(code: String, message: String): Nothing =
            throw TypedRunnerException(code, message, MutationDisposition.NONE)
        if (cmd.has("qaReadOnly")) refuse("INVALID_ARGUMENT", "Hide the keyboard is not a QA read")
        val budgetMs = KeyboardHidePolicy.budget(cmd.opt("budgetMs"))
            ?: refuse("INVALID_ARGUMENT", "Hide the keyboard needs a positive integer budgetMs")
        val deadline = SystemClock.uptimeMillis() + budgetMs
        val app = appPackage ?: refuse(KeyboardHidePolicy.CONTEXT_CHANGED, "Hide the keyboard needs the app under test")
        val windows = liveWindowsOrNull() ?: refuse(KeyboardHidePolicy.UNAVAILABLE, "the window inventory is unreadable")
        val front = QaHierarchy.front(windows, app) as? QaHierarchy.Front.App
            ?: refuse(KeyboardHidePolicy.CONTEXT_CHANGED, "the app under test is not alone in front")
        val top = QaHierarchy.focusedTop(front)
            ?: refuse(KeyboardHidePolicy.CONTEXT_CHANGED, "the app's top window does not hold focus")
        if (imeStateNow(windows, app) != QaHierarchy.ImeState.SHOWN) {
            refuse(KeyboardHidePolicy.UNAVAILABLE, "the keyboard is not proven shown")
        }
        if (!KeyboardHidePolicy.qualified(Build.FINGERPRINT)) {
            refuse(KeyboardHidePolicy.UNAVAILABLE, "this device build is not qualified for Hide the keyboard")
        }
        val info = instrumentation.uiAutomation.windows.firstOrNull { it.id == top.id }
            ?: refuse(KeyboardHidePolicy.CONTEXT_CHANGED, "the app's top window changed")
        val root = info.root ?: refuse(KeyboardHidePolicy.UNAVAILABLE, "the app's top window is unreadable")
        val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
        try {
            if (focused == null || !focused.isEditable || focused.packageName?.toString() != app) {
                refuse(KeyboardHidePolicy.UNAVAILABLE, "no single focused text input of the app")
            }
            if (!focused.refresh() || !focused.isFocused || SystemClock.uptimeMillis() >= deadline) {
                refuse(KeyboardHidePolicy.UNAVAILABLE, "the focused text input changed before Hide")
            }
            gate.counted(Primitive.CLEAR) { focused.performAction(AccessibilityNodeInfo.ACTION_CLEAR_FOCUS) }
        } finally {
            @Suppress("DEPRECATION")
            focused?.recycle()
            @Suppress("DEPRECATION")
            root.recycle()
        }
        return JSONObject().put("imeState", imeStateNow(liveWindowsOrNull(), app).wire)
    }

    private fun liveWindows(): List<QaHierarchy.RawWindow> =
        instrumentation.uiAutomation.windows.map { rawWindow(it, it.root?.packageName?.toString()) }

    private fun displayBounds(): QaHierarchy.Bounds {
        val size = Point()
        val windowManager = instrumentation.context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
        @Suppress("DEPRECATION")
        windowManager.defaultDisplay.getRealSize(size)
        return QaHierarchy.Bounds(0, 0, size.x, size.y)
    }

    private fun qaNodeJson(node: QaHierarchy.QaNode): JSONObject {
        val json = JSONObject()
            .put("index", node.index)
            .put("depth", node.depth)
        node.parentIndex?.let { json.put("parentIndex", it) }
        json
            .put("type", node.type)
            .put("label", node.label)
            .put("identifier", node.identifier)
            .put("packageName", node.packageName)
            .put("checked", node.checked)
            .put(
                "rect",
                JSONObject()
                    .put("x", node.rect.left)
                    .put("y", node.rect.top)
                    .put("width", node.rect.right - node.rect.left)
                    .put("height", node.rect.bottom - node.rect.top),
            )
            .put("hittable", node.hittable)
            .put("enabled", node.enabled)
            .put("selected", node.selected)
            .put("visibleToUser", node.visibleToUser)
            .put("clickable", node.clickable)
            .put("scrollable", node.scrollable)
        if (node.secure) json.put("secure", true)
        if (node.heading) json.put("heading", true)
        if (node.focused) json.put("focused", true)
        if (node.textHandle) json.put("textHandle", true)
        if (node.identifierIsLabel) json.put("identifierIsLabel", true)
        if (node.ownText) json.put("ownText", true)
        if (node.frameOnlyText) json.put("frameOnlyText", true)
        node.drawingOrder?.let { json.put("drawingOrder", it) }
        return json
    }

    private fun snapshotNode(node: AccessibilityNodeInfo, index: Int, bounds: Rect): JSONObject {
        val text = xmlSafe(node.text)
        val desc = xmlSafe(node.contentDescription)
        val visible = node.isVisibleToUser
        val enabled = node.isEnabled
        val json = JSONObject()
            .put("index", index)
            .put("type", xmlSafe(node.className))
            .put("label", text.ifBlank { desc })
            .put("identifier", normalizeIdentifier(xmlSafe(node.viewIdResourceName)).ifBlank { desc })
            .put("packageName", xmlSafe(node.packageName))
            .put("checked", node.isChecked)
            .put("rect", JSONObject().put("x", bounds.left).put("y", bounds.top).put("width", bounds.width()).put("height", bounds.height()))
            .put("hittable", HittableSemantics.fromSnapshotNode(enabled, visible))
            .put("enabled", enabled)
            .put("scrollable", node.isScrollable)
        if (node.isPassword) json.put("secure", true)
        if (node.isFocused) json.put("focused", true)
        return json
    }

    // The dump's roots: the active window's root plus every window's root (on
    // every display from API 30), collected in a HashSet as UiDevice does, so
    // the iteration order, and with it each node's index, is the same.
    private fun windowRoots(): Array<AccessibilityNodeInfo> {
        val automation = instrumentation.uiAutomation
        val roots = HashSet<AccessibilityNodeInfo>()
        automation.rootInActiveWindow?.let { roots.add(it) }
        val windows = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val byDisplay = automation.windowsOnAllDisplays
            (0 until byDisplay.size()).flatMap { byDisplay.valueAt(it) }
        } else {
            automation.windows
        }
        windows.forEach { window -> window.root?.let { roots.add(it) } }
        return roots.toTypedArray()
    }

    // UiAutomator's visible-bounds rule: screen bounds clipped to the display
    // and the node's window (a disjoint clip is ignored, as Rect.intersect
    // leaves the rect unchanged), then optionally to the first scrollable
    // ancestor's own visible bounds. UiObject2.visibleBounds trims; the
    // window dump does not.
    private fun visibleBoundsInScreen(
        node: AccessibilityNodeInfo,
        display: Rect,
        trimScrollableParent: Boolean,
    ): Rect {
        val bounds = Rect()
        node.getBoundsInScreen(bounds)
        bounds.intersect(display)
        node.window?.let { window ->
            val windowBounds = Rect()
            window.getBoundsInScreen(windowBounds)
            bounds.intersect(windowBounds)
        }
        if (trimScrollableParent) {
            var ancestor = node.parent
            while (ancestor != null) {
                if (ancestor.isScrollable) {
                    bounds.intersect(visibleBoundsInScreen(ancestor, display, trimScrollableParent = true))
                    break
                }
                ancestor = ancestor.parent
            }
        }
        return bounds
    }

    // The dump replaced characters XML cannot carry with '.'; null read as "".
    private fun xmlSafe(value: CharSequence?): String {
        if (value == null) return ""
        val out = StringBuilder(value.length)
        for (ch in value) {
            val invalid = ch in '\u0001'..'\u0008' || ch in '\u000B'..'\u000C' ||
                ch in '\u000E'..'\u001F' || ch in '\u007F'..'\u0084' ||
                ch in '\u0086'..'\u009F' || ch in '\uFDD0'..'\uFDDF'
            if (invalid) out.append('.') else out.append(ch)
        }
        return out.toString()
    }

    private fun tap(cmd: JSONObject): JSONObject {
        val exactIdentifier = cmd.optString("exactIdentifier").ifBlank { null }
        val exactType = cmd.optString("exactType").ifBlank { null }
        if (exactIdentifier != null && exactType != null) {
            val appPackage = cmd.optString("appBundleId").ifBlank { null }
            val includeSystemUi = cmd.optBoolean("includeSystemUi", false)
            val target = resolveExactPressNode(
                exactIdentifier,
                exactType,
                appPackage,
                includeSystemUi,
                requestedPoint(cmd),
                coverScreenshotAllowed(cmd),
            )
            val editable = target.isEditable
            val dispatched = try {
                guardNode(target)
                gate.counted(Primitive.TAP) { target.performAction(AccessibilityNodeInfo.ACTION_CLICK) }
            } finally {
                target.recycle()
            }
            if (!dispatched) {
                throw ExactPressException(
                    "INTERACTION_NOT_ACTUATED",
                    "none",
                    "accessibility-action-rejected",
                    "The exact accessibility target rejected ACTION_CLICK; no coordinate fallback was attempted.",
                )
            }
            val result = JSONObject()
                .put("tapped", true)
                .put("method", "accessibility-action")
                .put("identifier", exactIdentifier)
            // The core passes the post-act settle budget of this tap; without one the tap does not wait.
            if (editable && cmd.has("keyboardWaitMs")) {
                val shown = KeyboardEffect.await(
                    { imeBoundsInScreen() != null },
                    cmd.optLong("keyboardWaitMs", 0L).coerceAtLeast(0L),
                    SystemClock::uptimeMillis,
                    SystemClock::sleep,
                )
                result.put("keyboardShown", shown)
            }
            return result
        }

        val x = cmd.getDouble("x").roundToInt()
        val y = cmd.getDouble("y").roundToInt()
        if (!CoordinateBounds.contains(device.displayWidth, device.displayHeight, x, y)) {
            throw ExactPressException(
                "INTERACTION_NOT_ACTUATED",
                "none",
                "coordinate-out-of-bounds",
                "Requested tap point ($x, $y) lies outside the " +
                    "${device.displayWidth}x${device.displayHeight} display; nothing was injected.",
            )
        }
        val kbStart = SystemClock.uptimeMillis()
        val kb = applyKeyboardGuard(cmd, x, y)
        val kbMs = SystemClock.uptimeMillis() - kbStart
        guardPoint(x, y)
        return JSONObject().put("x", x).put("y", y).put("tapped", gate.counted(Primitive.TAP) { device.click(x, y) })
            .put("keyboardGuard", kb).put("keyboardGuardMs", kbMs)
    }

    // SYSTEM_ALERT_TAP_V1: one labelled button of a system dialog above the app, by accessibility action only.
    private fun systemAlertTap(cmd: JSONObject, appPackage: String?): JSONObject {
        val refuse = { code: String, message: String ->
            TypedRunnerException(code, "$code: $message; nothing was tapped", MutationDisposition.NONE)
        }
        val requested = cmd.optJSONArray("labels")
        val labels = (0 until (requested?.length() ?: 0)).map { requested!!.opt(it) as? String ?: "" }
        if (appPackage == null || labels.isEmpty() || labels.any { it.isEmpty() }) {
            throw refuse("INVALID_ARGUMENT", "systemAlertTap requires appBundleId and non-empty labels")
        }
        val live = instrumentation.uiAutomation.windows.map { info ->
            val root = info.root
            rawWindow(info, root?.packageName?.toString()) to root
        }
        val front = QaHierarchy.front(live.map { it.first }, appPackage)
        val alertRoot = (front as? QaHierarchy.Front.Alert)?.let { alert -> live.first { it.first.id == alert.window.id }.second }
        val copied = when (front) {
            is QaHierarchy.Front.Alert ->
                front.copy(window = front.window.copy(root = alertRoot?.let { QaHierarchy.copy(it, liveTree, QaHierarchy.CopyBudget(QaHierarchy.MAX_NODES + 1)) }))
            else -> front
        }
        val button = when (val match = QaHierarchy.dialogMatch(copied, labels, QaHierarchy.SYSTEM_DIALOG_OWNERS)) {
            is QaHierarchy.DialogMatch.Refused -> throw refuse(match.code, match.message)
            is QaHierarchy.DialogMatch.Button -> match
        }
        val target = button.path.fold(alertRoot) { node, index -> node?.getChild(index) }
        if (target == null || !target.isEnabled || target.text?.toString() != button.label) {
            throw refuse("SYSTEM_ALERT_CHANGED", "the system dialog or its button changed before the tap")
        }
        val rect = Rect().also { target.getBoundsInScreen(it) }
        if (!gate.counted(Primitive.ALERT) { target.performAction(AccessibilityNodeInfo.ACTION_CLICK) }) {
            throw refuse("SYSTEM_ALERT_TAP_FAILED", "the system dialog button rejected ACTION_CLICK")
        }
        // Only an alert window yields a match.
        val alert = copied as QaHierarchy.Front.Alert
        val deadline = SystemClock.uptimeMillis() + SYSTEM_ALERT_CLOSE_TIMEOUT_MS
        var closed = QaHierarchy.closed(alert, liveWindows(), appPackage)
        while (!closed && SystemClock.uptimeMillis() < deadline) {
            SystemClock.sleep(100)
            closed = QaHierarchy.closed(alert, liveWindows(), appPackage)
        }
        return JSONObject()
            .put("tappedLabel", button.label)
            .put(
                "tappedRect",
                JSONObject().put("x", rect.left).put("y", rect.top).put("width", rect.width()).put("height", rect.height()),
            )
            .put("alertClosed", closed)
    }

    private fun requestedPoint(cmd: JSONObject): Point? {
        val x = cmd.optDouble("x", Double.NaN)
        val y = cmd.optDouble("y", Double.NaN)
        return if (x.isNaN() || y.isNaN()) null else Point(x.roundToInt(), y.roundToInt())
    }

    private fun resolveExactPressNode(
        identifier: String,
        type: String,
        appPackage: String?,
        includeSystemUi: Boolean,
        requested: Point?,
        coverScreenshot: Boolean,
    ): AccessibilityNodeInfo {
        if (!includeSystemUi && appPackage == null) {
            throw ExactPressException(
                "INTERACTION_NOT_ACTUATED",
                "none",
                "app-window-unavailable",
                "Exact Android interaction requires the owned app package. $SYSTEM_UI_OPT_IN_HINT",
            )
        }
        val matches = mutableListOf<AccessibilityNodeInfo>()
        val stack = ArrayDeque<AccessibilityNodeInfo>()
        instrumentation.uiAutomation.windows.forEach { window ->
            val root = window.root ?: return@forEach
            val packageName = root.packageName?.toString()
            if (includeSystemUi || packageName == appPackage) {
                stack.addLast(AccessibilityNodeInfo.obtain(root))
            }
        }
        var visited = 0
        while (stack.isNotEmpty() && visited++ < 20_000) {
            val node = stack.removeLast()
            for (index in 0 until node.childCount) {
                node.getChild(index)?.let { stack.addLast(it) }
            }
            val nodeIdentifier = normalizeIdentifier(node.viewIdResourceName.orEmpty())
                .ifBlank { node.contentDescription?.toString().orEmpty() }
            val nodeType = node.className?.toString().orEmpty()
            if (nodeIdentifier == identifier && nodeType == type) matches.add(node) else node.recycle()
        }
        val traversalComplete = ExactPressSafety.traversalComplete(stack.size)
        while (stack.isNotEmpty()) stack.removeLast().recycle()
        if (!traversalComplete) {
            matches.forEach { it.recycle() }
            throw ExactPressException(
                "INTERACTION_NOT_ACTUATED",
                "none",
                "exact-target-unresolved",
                "Exact Android interaction exhausted its traversal budget; refusing partial evidence.",
            )
        }
        if (requested == null) {
            matches.forEach { it.recycle() }
            throw ExactPressException(
                "INTERACTION_NOT_ACTUATED",
                "none",
                "exact-target-point-unavailable",
                "Exact Android interaction has no owned snapshot point; refusing to guess.",
            )
        }
        val chosen = nodeContaining(matches, requested)
        if (chosen == null) {
            val found = matches.size
            matches.forEach { it.recycle() }
            throw ExactPressException(
                "INTERACTION_NOT_ACTUATED",
                "none",
                if (found == 0) "exact-target-missing" else "exact-target-ambiguous",
                if (found == 0) {
                    "Exact Android interaction resolved no matching target " +
                        (if (includeSystemUi) "on screen" else "inside the owned app window") +
                        "; refusing to guess." +
                        (if (includeSystemUi) "" else " $SYSTEM_UI_OPT_IN_HINT")
                } else {
                    "Exact Android interaction resolved $found matching targets and none " +
                        "uniquely contains the requested point; refusing to guess."
                },
            )
        }
        matches.forEach { if (it !== chosen) it.recycle() }
        return clickableAncestorOrSelf(chosen, requested, coverScreenshot)
    }

    private fun nodeContaining(
        matches: List<AccessibilityNodeInfo>,
        requested: Point?,
    ): AccessibilityNodeInfo? {
        if (requested == null) return null
        val bounds = Rect()
        return matches
            .filter { node ->
                node.getBoundsInScreen(bounds)
                bounds.contains(requested.x, requested.y)
            }
            .singleOrNull()
    }

    // A labelled RN node (accessibilityLabel on a Text/Image inside a Pressable)
    // is not itself clickable, so ACTION_CLICK would be rejected on a target a
    // coordinate tap used to hit through its ancestor.
    private fun clickableAncestorOrSelf(
        node: AccessibilityNodeInfo,
        requested: Point,
        coverScreenshot: Boolean,
    ): AccessibilityNodeInfo {
        if (!liveTargetContains(node, requested)) {
            node.recycle()
            throw exactTargetNotHittable()
        }
        val clickable = if (node.isClickable) {
            node
        } else {
            var current: AccessibilityNodeInfo? = node.parent
            var depth = 0
            var owner: AccessibilityNodeInfo? = null
            while (current != null && depth++ < CLICKABLE_ANCESTOR_MAX_DEPTH) {
                if (current.isClickable) {
                    owner = current
                    break
                }
                val next = current.parent
                current.recycle()
                current = next
            }
            if (owner == null) {
                current?.recycle()
                node.recycle()
                throw ExactPressException(
                    "INTERACTION_NOT_ACTUATED",
                    "none",
                    "exact-target-not-clickable",
                    "Exact Android target has no live clickable owner; no coordinate fallback was attempted.",
                )
            }
            if (!liveTargetContains(owner, requested)) {
                owner.recycle()
                node.recycle()
                throw exactTargetNotHittable()
            }
            node.recycle()
            owner
        }
        try {
            requireUnoccluded(clickable, requested, coverScreenshot)
            return clickable
        } catch (error: Throwable) {
            clickable.recycle()
            throw error
        }
    }

    // DISPATCH_OCCLUSION_GUARD_V1: an enabled clickable node of the target's window
    // drawn above it, or a window above it at the point, refuses the tap. Only when the
    // request allows a screenshot does a view painted over the whole target refuse it too.
    // Reported draw order can put a hidden node on top (see PaintedCover), so one that such
    // a screenshot proves hidden covers nothing, unless the view hiding it is drawn over the
    // target too: that view is then the cover.
    private fun requireUnoccluded(
        target: AccessibilityNodeInfo,
        requested: Point,
        coverScreenshot: Boolean,
        rechecked: Boolean = false,
    ) {
        val targetPath = zOrderPath(target) ?: throw exactTargetZOrderUnresolved()
        val window = instrumentation.uiAutomation.windows.firstOrNull { it.id == target.windowId }
            ?: throw exactTargetNotHittable()
        val root = window.root ?: throw exactTargetNotHittable()
        val stack = ArrayDeque<AccessibilityNodeInfo>()
        stack.addLast(AccessibilityNodeInfo.obtain(root))
        var visited = 0
        var sameWindow = ExactPressSafety.OcclusionVerdict.CLEAR
        val bounds = Rect()
        var cover: JSONObject? = null
        var hiddenAbove = false
        while (stack.isNotEmpty() && visited++ < 20_000) {
            val candidate = stack.removeLast()
            for (index in 0 until candidate.childCount) {
                candidate.getChild(index)?.let { stack.addLast(it) }
            }
            candidate.getBoundsInScreen(bounds)
            val actionableAtPoint = candidate.isEnabled && candidate.isVisibleToUser &&
                candidate.isClickable && !bounds.isEmpty &&
                bounds.contains(requested.x, requested.y)
            if (actionableAtPoint) {
                sameWindow = zOrderPath(candidate)?.let {
                    ExactPressSafety.sameWindowOcclusion(targetPath, it)
                } ?: ExactPressSafety.OcclusionVerdict.UNKNOWN
            }
            if (sameWindow == ExactPressSafety.OcclusionVerdict.OCCLUDED) {
                val hiding = paintedCover(candidate, root, coverScreenshot)
                if (hiding == null) {
                    cover = coverOf(candidate.viewIdResourceName, bounds)
                } else if (
                    ExactPressSafety.sameWindowOcclusion(targetPath, hiding.path) == ExactPressSafety.OcclusionVerdict.CLEAR
                ) {
                    hiddenAbove = true
                    sameWindow = ExactPressSafety.OcclusionVerdict.CLEAR
                } else {
                    cover = hiding.cover
                }
            }
            candidate.recycle()
            if (sameWindow != ExactPressSafety.OcclusionVerdict.CLEAR) break
        }
        val traversalComplete = ExactPressSafety.traversalComplete(stack.size)
        while (stack.isNotEmpty()) stack.removeLast().recycle()
        val otherWindows = ExactPressSafety.coveredByOtherWindow(
            liveWindows(),
            target.windowId,
            requested.x,
            requested.y,
        )
        when (ExactPressSafety.occlusionOutcome(sameWindow, otherWindows)) {
            ExactPressSafety.Outcome.OCCLUDED -> throw FocusTargetOccludedException(OCCLUDED_MESSAGE, cover)
            ExactPressSafety.Outcome.UNRESOLVED -> throw exactTargetZOrderUnresolved()
            ExactPressSafety.Outcome.CLEAR -> Unit
        }
        if (!traversalComplete) {
            throw ExactPressException(
                "INTERACTION_NOT_ACTUATED",
                "none",
                "exact-target-unresolved",
                "Exact Android occlusion traversal exhausted its budget; refusing partial evidence.",
            )
        }
        val painted = paintedCover(target, root, coverScreenshot)?.cover
        if (rechecked && painted != null) throw FocusTargetOccludedException(OCCLUDED_MESSAGE, painted)
        if (rechecked || (painted == null && !hiddenAbove)) return
        // An animation moves pixels before the reported frames agree, so one picture never decides. Every
        // check runs again, because the tap may now go out later than the first ones were made.
        SystemClock.sleep(PAINT_RECHECK_MS)
        if (!target.refresh() || !liveTargetContains(target, requested)) throw exactTargetNotHittable()
        requireUnoccluded(target, requested, coverScreenshot, rechecked = true)
    }

    private class HidingView(val cover: JSONObject, val path: List<ExactPressSafety.ZOrderStep>)

    // The screenshot stays in memory and only answers whether the target is on screen.
    private fun paintedCover(
        target: AccessibilityNodeInfo,
        root: AccessibilityNodeInfo,
        coverScreenshot: Boolean,
    ): HidingView? {
        val nodes = mutableListOf<PaintedCover.Node>()
        val steps = mutableListOf<ExactPressSafety.ZOrderStep>()
        val identifiers = mutableListOf<String?>()
        var targetIndex: Int? = null
        val stack = ArrayDeque<Pair<AccessibilityNodeInfo, Int?>>()
        stack.addLast(AccessibilityNodeInfo.obtain(root) to null)
        val onScreen = Rect()
        while (stack.isNotEmpty()) {
            val (node, parent) = stack.removeLast()
            val index = nodes.size
            if (node == target) targetIndex = index
            node.getBoundsInScreen(onScreen)
            nodes.add(
                PaintedCover.Node(
                    parent = parent,
                    rect = boundsOf(onScreen),
                    visible = node.isVisibleToUser,
                    content = PaintedCover.contentOf(node.className?.toString(), node.text?.toString()),
                    whole = wholeOnScreen(node, onScreen),
                ),
            )
            identifiers.add(node.viewIdResourceName)
            steps.add(zOrderStep(node))
            for (child in node.childCount - 1 downTo 0) node.getChild(child)?.let { stack.addLast(it to index) }
            node.recycle()
            if (nodes.size >= PAINT_MAX_NODES) {
                while (stack.isNotEmpty()) stack.removeLast().first.recycle()
                return null
            }
        }
        val bound = targetIndex ?: return null
        val cover = PaintedCover.coverOf(nodes, bound, coverScreenshot, ::screenPixels) ?: return null
        val rect = nodes[cover].rect
        return HidingView(
            coverOf(identifiers[cover], Rect(rect.left, rect.top, rect.right, rect.bottom)),
            generateSequence(cover) { nodes[it].parent }.map { steps[it] }.toList().asReversed(),
        )
    }

    // Instrumented tests count the pictures it takes.
    internal var takeCoverScreenshot: () -> Bitmap? = { instrumentation.uiAutomation.takeScreenshot() }

    // Only the core knows whether the run withholds screenshots, so a request that does not say takes none.
    private fun coverScreenshotAllowed(cmd: JSONObject) = cmd.optBoolean("coverScreenshot", false)

    private fun screenPixels(): PaintedCover.Pixels? {
        val shot = takeCoverScreenshot() ?: return null
        // A hardware bitmap refuses getPixels.
        val readable = shot.copy(Bitmap.Config.ARGB_8888, false)
        shot.recycle()
        if (readable == null) return null
        val argb = IntArray(readable.width * readable.height)
        readable.getPixels(argb, 0, readable.width, 0, 0, readable.width, readable.height)
        return PaintedCover.Pixels(readable.width, readable.height, argb).also { readable.recycle() }
    }

    private fun boundsOf(rect: Rect) = QaHierarchy.Bounds(rect.left, rect.top, rect.right, rect.bottom)

    // Only the resource id names it: a content description is app text.
    private fun coverOf(resourceName: String?, bounds: Rect): JSONObject {
        val cover = JSONObject().put("x", bounds.left).put("y", bounds.top)
            .put("width", bounds.width()).put("height", bounds.height())
        val identifier = normalizeIdentifier(resourceName.orEmpty())
        return if (identifier.isBlank()) cover else cover.put("identifier", identifier)
    }

    // The exact focus tap binds the input's own accessibility node, then runs the
    // same occlusion guard before any tap.
    private fun requireFocusTapUnoccluded(
        input: UiObject2,
        appPackage: String?,
        x: Int,
        y: Int,
        coverScreenshot: Boolean,
    ) {
        val node = inputNode(input, appPackage) ?: throw ExactPressException(
            "INTERACTION_NOT_ACTUATED",
            "none",
            "exact-target-unresolved",
            "The exact Android input could not be bound to one accessibility node; no tap or typing was performed.",
        )
        try {
            requireUnoccluded(node, Point(x, y), coverScreenshot)
        } finally {
            node.recycle()
        }
    }

    private fun inputNode(input: UiObject2, appPackage: String?): AccessibilityNodeInfo? {
        val className = runCatching { input.className }.getOrNull() ?: return null
        val identifier = runCatching { objectIdentifier(input) }.getOrNull()
        val visible = runCatching { Rect(input.visibleBounds) }.getOrNull() ?: return null
        val matches = mutableListOf<AccessibilityNodeInfo>()
        val stack = ArrayDeque<AccessibilityNodeInfo>()
        instrumentation.uiAutomation.windows.forEach { window ->
            val root = window.root ?: return@forEach
            if (window.type == AccessibilityWindowInfo.TYPE_APPLICATION &&
                (appPackage == null || root.packageName?.toString() == appPackage)
            ) {
                stack.addLast(AccessibilityNodeInfo.obtain(root))
            }
        }
        var visited = 0
        val bounds = Rect()
        while (stack.isNotEmpty() && visited++ < 20_000) {
            val node = stack.removeLast()
            for (index in 0 until node.childCount) {
                node.getChild(index)?.let { stack.addLast(it) }
            }
            val nodeIdentifier = normalizeIdentifier(node.viewIdResourceName.orEmpty())
                .ifBlank { node.contentDescription?.toString().orEmpty() }
                .ifBlank { null }
            node.getBoundsInScreen(bounds)
            if (node.className?.toString() == className && nodeIdentifier == identifier &&
                (identifier != null || bounds == visible)
            ) {
                matches.add(node)
            } else {
                node.recycle()
            }
        }
        val complete = ExactPressSafety.traversalComplete(stack.size)
        while (stack.isNotEmpty()) stack.removeLast().recycle()
        val chosen = if (!complete) {
            null
        } else {
            matches.singleOrNull() ?: matches.filter {
                it.getBoundsInScreen(bounds)
                bounds == visible
            }.singleOrNull()
        }
        matches.forEach { if (it !== chosen) it.recycle() }
        return chosen
    }

    private fun exactTargetZOrderUnresolved(): ExactPressException = ExactPressException(
        "INTERACTION_NOT_ACTUATED",
        "none",
        "exact-target-unresolved",
        "Exact Android draw order at the requested point could not be resolved " +
            "(unavailable below API 24, or the node path exceeded its depth cap); " +
            "refusing rather than pressing a possibly covered control.",
    )

    private fun zOrderStep(node: AccessibilityNodeInfo) = ExactPressSafety.ZOrderStep(
        nodeIdentity = node.hashCode(),
        drawingOrder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) node.drawingOrder else null,
    )

    private fun zOrderPath(node: AccessibilityNodeInfo): List<ExactPressSafety.ZOrderStep>? {
        val path = mutableListOf<ExactPressSafety.ZOrderStep>()
        var current: AccessibilityNodeInfo? = AccessibilityNodeInfo.obtain(node)
        var depth = 0
        while (current != null && depth++ < 64) {
            path.add(zOrderStep(current))
            val parent = current.parent
            current.recycle()
            current = parent
        }
        if (current != null) {
            current.recycle()
            return null
        }
        return path.asReversed()
    }

    private fun liveTargetContains(node: AccessibilityNodeInfo, requested: Point): Boolean {
        val bounds = Rect()
        node.getBoundsInScreen(bounds)
        return ExactPressSafety.liveTargetIsHittable(
            node.isEnabled,
            node.isVisibleToUser,
            !bounds.isEmpty && bounds.contains(requested.x, requested.y),
        )
    }

    private fun exactTargetNotHittable(): ExactPressException = ExactPressException(
        "INTERACTION_NOT_ACTUATED",
        "none",
        "exact-target-not-hittable",
        "Exact Android target is disabled, invisible, obscured, or no longer owns the requested point.",
    )

    private fun imeBoundsInScreen(): Rect? {
        val ime = instrumentation.uiAutomation.windows
            .firstOrNull { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD } ?: return null
        val r = Rect()
        ime.getBoundsInScreen(r)
        return if (r.isEmpty) null else r
    }

    private fun applyKeyboardGuard(cmd: JSONObject, x: Int, y: Int): String {
        if (!cmd.optBoolean("guardKeyboard", true)) return "off"
        val b = imeBoundsInScreen() ?: return "no_keyboard"
        return if (KeyboardGuard.shouldDismiss(b.left, b.top, b.right, b.bottom, x, y, 150)) {
            guardKey()
            gate.counted(Primitive.GUARD) { device.pressBack() }
            device.waitForIdle(1500)
            "dismissed"
        } else {
            "not_occluded"
        }
    }

    private fun type(cmd: JSONObject): JSONObject {
        recordedTypeTarget = null
        val text = cmd.optString("text")
        // GH #581: bind the declared input exactly — never "click then use
        // whatever is focused". One operation resolves the target, skips the
        // focus tap only when THAT input is focused, otherwise taps the
        // declared focus point and proves the same input gained focus.
        val resolved = try {
            resolveExactTypeTarget(cmd)
        } catch (e: NoTextInputTargetException) {
            return typeFocusedHidden(cmd, text) ?: throw e
        }
        val target = resolved.obj
        var focusTap = "skipped-exact-focused"
        if (!isFocusedSafely(target)) {
            val bounds = target.visibleBounds
            val fx = cmd.optDouble("focusX", cmd.optDouble("x", bounds.exactCenterX().toDouble()))
                .roundToInt()
            val fy = cmd.optDouble("focusY", cmd.optDouble("y", bounds.exactCenterY().toDouble()))
                .roundToInt()
            imeBoundsInScreen()?.let { ime ->
                if (ime.contains(fx, fy)) {
                    throw FocusTargetOccludedException(
                        "FOCUS_TARGET_OCCLUDED: the focus tap point sits inside the visible keyboard; no tap or typing was performed. Dismiss the keyboard or scroll the input into view, then retry."
                    )
                }
            }
            requireFocusTapUnoccluded(
                target,
                cmd.optString("appBundleId").ifBlank { null },
                fx,
                fy,
                coverScreenshotAllowed(cmd),
            )
            guardPoint(fx, fy)
            gate.counted(Primitive.FOCUS) { device.click(fx, fy) }
            val deadline = SystemClock.uptimeMillis() + cmd.optLong("focusWaitMs", 1500L)
            var focused = false
            while (true) {
                if (isFocusedSafely(target)) {
                    focused = true
                    break
                }
                if (SystemClock.uptimeMillis() >= deadline) break
                SystemClock.sleep(100)
            }
            if (!focused) {
                throw TextTargetFocusFailedException(
                    "TEXT_TARGET_FOCUS_FAILED: the bound input did not gain focus after tapping the declared focus target; no typing was performed. Increase waitForKeyboardMs or refresh the snapshot and retry."
                )
            }
            focusTap = "performed"
        }

        // Story 10 (#391): ACTION_SET_TEXT primary — atomic, full-Unicode
        // (emoji survive), fires the change events RN's onChangeText listens
        // to. Read back to classify the outcome; per-char keyevents (Maestro's
        // 75 ms pacing) only when the set was flat-out ignored and every
        // character has a keyevent representation. The value goes through the
        // bound input's own node: UiObject2.setText would log it.
        val node = when (val binding = bindInputNode(target, requireFocused = true)) {
            is InputBinding.Bound -> binding.node
            else -> throw NoTextInputTargetException(
                "NO_TEXT_INPUT_TARGET: the focused input could not be bound to exactly one accessibility node; no typing was performed"
            )
        }
        val before = readInput(node).text
        guardNode(node)
        val arguments = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }
        gate.counted(Primitive.TEXT) { node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments) }
        val after = readInput(node).text
        var outcome = TextInputRecipe.classifySetText(text, before, after)
        var method = "setText"
        // Before any refusal below: the final read finds the field again only through this record.
        recordTypeTarget(target, node, cmd, before)
        refuseSameDots(node, text, before, after)

        if (outcome == TextInputRecipe.SetTextOutcome.REJECTED) {
            // Codex P2 (#564): an empty request is a CLEAR — it has no keyevent
            // representation, but the stale-length delete pass below is exactly
            // how to honor it, so it must not throw here. Non-empty text must
            // map to keyevents AND fit the paced-typing budget (round-3: past
            // ~200 chars the 75 ms pacing would blow the client's 35 s budget).
            if (!TextInputRecipe.keyEventFallbackViable(text)) {
                throw SetTextRejectedException(
                    "Bound field ignored ACTION_SET_TEXT and the text has no viable keyevent fallback (non-ASCII or exceeds the paced-typing budget).",
                    mutation = MutationDisposition.NONE,
                )
            }
            // Codex P2 round-2 (#564): keyevents land in whatever is focused
            // NOW — if focus moved (OTP auto-advance), typing would hit the
            // wrong field. Refuse; the Maestro tier re-taps the target ref.
            val stillFocused = isFocusedSafely(target)
            if (!stillFocused) {
                throw SetTextRejectedException(
                    "Focus moved away from the target after ACTION_SET_TEXT — refusing the keyevent fallback (it would type into the newly focused field).",
                    mutation = MutationDisposition.NONE,
                )
            }
            // The rejected set left the prior value in place — clear it with
            // move-to-end + deletes so the keyevent pass can't append.
            val staleLen = before?.length ?: 0
            if (staleLen > 0) {
                injectKey(KeyEvent.KEYCODE_MOVE_END, 0)
                repeat(staleLen) { injectKey(KeyEvent.KEYCODE_DEL, 0) }
            }
            for (ch in text) {
                val stroke = TextInputRecipe.keyStrokeFor(ch) ?: continue
                injectKey(
                    stroke.keyCode,
                    if (stroke.shift) KeyEvent.META_SHIFT_ON else 0,
                )
                SystemClock.sleep(TextInputRecipe.KEYEVENT_PACING_MS)
            }
            method = "keyevents"
            outcome = TextInputRecipe.classifySetText(text, before, readInput(node).text)
            // Codex P2 round-2 (#564): the keyevent tier is judged strictly —
            // a TRANSFORMED read-back on a field that started non-empty can be
            // an under-deleted `old + text` remnant, not a formatter, so only
            // exact matches (or empty-start transforms) count as landed.
            if (!TextInputRecipe.keyEventOutcomeUsable(outcome, beforeWasEmpty = before.isNullOrEmpty())) {
                throw SetTextRejectedException(
                    "Bound field ignored both ACTION_SET_TEXT and the keyevent fallback.",
                    mutation = MutationDisposition.OBSERVED,
                )
            }
        }
        // Codex P2 (#564): UNVERIFIED (no read-back — the target node went
        // stale after a re-render) is NOT retype-fodder: the set may have
        // landed, so a keyevent pass could double-apply. Report honestly and
        // let the bridge's own verification layers arbitrate.

        // GH #581: requested text is never echoed back (secret safety).
        return JSONObject()
            .put("typed", true)
            .put("method", method)
            .put("setTextOutcome", outcome.name.lowercase())
            .put("focusTap", focusTap)
            .put("inputResolution", resolved.resolution)
    }

    // UiAutomator omits hidden inputs; bind by exact accessibility identity and never fall back to focus-only keyevents.
    private fun typeFocusedHidden(cmd: JSONObject, text: String): JSONObject? {
        val identifier = cmd.optString("snapshotIdentifier").ifBlank { null } ?: return null
        val matches = mutableListOf<AccessibilityNodeInfo>()
        val stack = ArrayDeque<AccessibilityNodeInfo>()
        windowRoots().forEach { stack.addLast(it) }
        var visited = 0
        while (stack.isNotEmpty() && visited++ < 20_000) {
            val node = stack.removeLast()
            for (index in 0 until node.childCount) {
                node.getChild(index)?.let { stack.addLast(it) }
            }
            val nodeIdentifier = normalizeIdentifier(node.viewIdResourceName.orEmpty())
                .ifBlank { node.contentDescription?.toString().orEmpty() }
            if (nodeIdentifier == identifier) matches.add(node) else node.recycle()
        }
        val complete = ExactPressSafety.traversalComplete(stack.size)
        while (stack.isNotEmpty()) stack.removeLast().recycle()
        val node = matches.singleOrNull()
        if (!complete || node == null) {
            matches.forEach { it.recycle() }
            return null
        }
        val className = node.className?.toString().orEmpty()
        val bounds = Rect().also { node.getBoundsInScreen(it) }
        val expectedClass = cmd.optString("snapshotElementType").ifBlank { null }
        val appPackage = cmd.optString("appBundleId").ifBlank { null }
        val described = describedBounds(cmd)
        val eligibleOnceFocused = FocusedHiddenInput.eligible(
            isInputClass = INPUT_CLASS_PATTERN.matcher(className).matches(),
            classMatches = expectedClass == null || className == expectedClass,
            editable = node.isEditable,
            enabled = node.isEnabled,
            focused = true,
            visibleToUser = node.isVisibleToUser,
            boundsEmpty = bounds.isEmpty,
            packageMatches = appPackage == null || node.packageName?.toString() == appPackage,
            frameMatches = described == null || boundsMatch(bounds, described),
        )
        if (!eligibleOnceFocused) {
            node.recycle()
            return null
        }
        if (!node.isFocused) {
            node.recycle()
            throw NoTextInputTargetException(
                "NO_TEXT_INPUT_TARGET: input \"$identifier\" is not visible to the user and is not focused; no typing was performed"
            )
        }
        val before = readInput(node).text
        guardNode(node)
        val arguments = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }
        gate.counted(Primitive.TEXT) { node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments) }
        val after = readInput(node).text
        val outcome = TextInputRecipe.classifySetText(text, before, after)
        recordedTypeTarget = RecordedTypeTarget(
            target = null,
            node = node,
            operationToken = optionalString(cmd, "operationToken"),
            className = className,
            identifier = identifier,
            bounds = bounds,
            snapshotGeneration = optionalInt(cmd, "snapshotGeneration"),
            snapshotNodeIndex = optionalInt(cmd, "snapshotNodeIndex"),
            before = before,
        )
        refuseSameDots(node, text, before, after)
        if (outcome == TextInputRecipe.SetTextOutcome.REJECTED) {
            throw SetTextRejectedException(
                "The input is not visible to the user and ignored ACTION_SET_TEXT; the keyevent fallback is not used for such an input.",
                mutation = MutationDisposition.NONE,
            )
        }
        // GH #581: requested text is never echoed back (secret safety).
        return JSONObject()
            .put("typed", true)
            .put("method", "setText")
            .put("setTextOutcome", outcome.name.lowercase())
            .put("focusTap", "skipped-exact-focused")
            .put("inputResolution", "identifier-focused-hidden")
    }

    // For every outcome: a new password that is itself made of dots reads back as ACCEPTED.
    // POSSIBLE, so that nothing is typed again: the app may have kept the new password.
    private fun refuseSameDots(node: AccessibilityNodeInfo, requested: String, before: String?, after: String?) {
        if (!node.isPassword || !TextInputRecipe.sameDots(requested, before, after)) return
        throw SetTextRejectedException(
            "The password field shows the same dots as before, so QaReN cannot tell whether the app kept the new password",
            mutation = MutationDisposition.POSSIBLE,
        )
    }

    private data class ResolvedInput(val obj: UiObject2, val resolution: String)

    // A null target is an input bound from the accessibility tree alone (AI-489). Not a data class: toString() would
    // print the field's earlier text.
    private class RecordedTypeTarget(
        val target: UiObject2?,
        val node: AccessibilityNodeInfo,
        val operationToken: String?,
        val className: String,
        val identifier: String?,
        val bounds: Rect,
        val snapshotGeneration: Int?,
        val snapshotNodeIndex: Int?,
        val before: String?,
    )

    private var recordedTypeTarget: RecordedTypeTarget? = null

    private fun optionalInt(cmd: JSONObject, key: String): Int? =
        if (cmd.has(key) && !cmd.isNull(key)) cmd.getInt(key) else null

    private fun optionalString(cmd: JSONObject, key: String): String? =
        cmd.optString(key).ifBlank { null }

    private fun recordTypeTarget(target: UiObject2, node: AccessibilityNodeInfo, cmd: JSONObject, before: String?) {
        val className = runCatching { target.className ?: "" }
            .getOrDefault(optionalString(cmd, "snapshotElementType").orEmpty())
        val identifier = runCatching { objectIdentifier(target) }
            .getOrDefault(optionalString(cmd, "snapshotIdentifier"))
        val bounds = runCatching { Rect(target.visibleBounds) }
            .getOrElse { describedBounds(cmd) ?: Rect() }
        recordedTypeTarget = RecordedTypeTarget(
            target = target,
            node = node,
            operationToken = optionalString(cmd, "operationToken"),
            className = className,
            identifier = identifier,
            bounds = bounds,
            snapshotGeneration = optionalInt(cmd, "snapshotGeneration"),
            snapshotNodeIndex = optionalInt(cmd, "snapshotNodeIndex"),
            before = before,
        )
    }

    private fun objectIdentifier(obj: UiObject2): String? {
        val res = obj.resourceName?.let { normalizeIdentifier(it) }
        if (!res.isNullOrBlank()) return res
        val desc = obj.contentDescription
        return if (desc.isNullOrBlank()) null else desc.toString()
    }

    private fun isFocusedSafely(obj: UiObject2): Boolean = try {
        obj.isFocused
    } catch (e: StaleObjectException) {
        false
    }

    private fun inputCandidates(): List<UiObject2> =
        device.findObjects(By.clazz(INPUT_CLASS_PATTERN)).orEmpty()

    private fun boundsMatch(a: Rect, b: Rect, tolerance: Int = 8): Boolean =
        abs(a.centerX() - b.centerX()) <= tolerance &&
            abs(a.centerY() - b.centerY()) <= tolerance &&
            abs(a.width() - b.width()) <= tolerance &&
            abs(a.height() - b.height()) <= tolerance

    private fun strictlyContains(outer: Rect, inner: Rect): Boolean =
        outer != inner && outer.contains(inner)

    private fun describedBounds(cmd: JSONObject): Rect? {
        val bounds = cmd.optJSONObject("targetBounds") ?: return null
        return Rect(
            bounds.getDouble("x").roundToInt(),
            bounds.getDouble("y").roundToInt(),
            (bounds.getDouble("x") + bounds.getDouble("width")).roundToInt(),
            (bounds.getDouble("y") + bounds.getDouble("height")).roundToInt(),
        )
    }

    private fun targetIdentities(candidates: List<UiObject2>): List<TextInputRecipe.TargetIdentity> =
        candidates.map { candidate ->
            val bounds = candidate.visibleBounds
            TextInputRecipe.TargetIdentity(
                type = candidate.className ?: "",
                identifier = objectIdentifier(candidate),
                frame = TextInputRecipe.TargetFrame(
                    bounds.left,
                    bounds.top,
                    bounds.right,
                    bounds.bottom,
                ),
            )
        }

    // Exact binding tiers mirroring the iOS runner: unique identifier across
    // ALL recognized inputs, then unique bounds-equality, then a unique (or
    // strictly nested) point hit. Never "first match", never ambient focus for
    // a supplied target.
    private fun resolveExactTypeTarget(cmd: JSONObject): ResolvedInput {
        val identifier = cmd.optString("snapshotIdentifier").ifBlank { null }
        val expectedClass = cmd.optString("snapshotElementType").ifBlank { null }
        val allCandidates = inputCandidates()
        val described = describedBounds(cmd)
        if (identifier != null) {
            return when (
                val resolution = TextInputRecipe.resolveIdentifier(
                    targetIdentities(allCandidates),
                    expectedClass,
                    identifier,
                    described?.let {
                        TextInputRecipe.TargetFrame(it.left, it.top, it.right, it.bottom)
                    },
                    requireFrame = true,
                )
            ) {
                is TextInputRecipe.TargetResolution.Unique -> ResolvedInput(
                    allCandidates[resolution.index],
                    "identifier",
                )
                TextInputRecipe.TargetResolution.Ambiguous -> throw NoTextInputTargetException(
                    "NO_TEXT_INPUT_TARGET: identifier \"$identifier\" matches multiple text inputs; no typing was performed"
                )
                TextInputRecipe.TargetResolution.Absent -> throw NoTextInputTargetException(
                    "NO_TEXT_INPUT_TARGET: no text input matches identifier \"$identifier\"; no typing was performed"
                )
            }
        }
        val candidates = allCandidates.filter {
            expectedClass == null || (it.className ?: "") == expectedClass
        }
        if (described != null) {
            val byBounds = candidates.filter { boundsMatch(it.visibleBounds, described) }
            if (byBounds.size > 1) {
                throw NoTextInputTargetException(
                    "NO_TEXT_INPUT_TARGET: the described bounds match ${byBounds.size} text inputs; no typing was performed"
                )
            }
            return ResolvedInput(
                byBounds.firstOrNull() ?: throw NoTextInputTargetException(
                    "NO_TEXT_INPUT_TARGET: no text input matches the described bounds; refresh the snapshot and rebind, no typing was performed"
                ),
                "bounds",
            )
        }
        if (cmd.has("x") && cmd.has("y")) {
            val px = cmd.getDouble("x").roundToInt()
            val py = cmd.getDouble("y").roundToInt()
            val containing = candidates.filter { it.visibleBounds.contains(px, py) }
                .sortedBy { it.visibleBounds.width().toLong() * it.visibleBounds.height() }
            when {
                containing.isEmpty() -> throw NoTextInputTargetException(
                    "NO_TEXT_INPUT_TARGET: no text input exists at ($px, $py); typing into a previously focused field was removed — bind the input's ref/testID and retry"
                )
                containing.size == 1 -> return ResolvedInput(containing[0], "point")
                else -> {
                    for (i in 0 until containing.size - 1) {
                        if (!strictlyContains(containing[i + 1].visibleBounds, containing[i].visibleBounds)) {
                            throw NoTextInputTargetException(
                                "NO_TEXT_INPUT_TARGET: multiple non-nested text inputs overlap ($px, $py); bind the input's ref/testID and retry"
                            )
                        }
                    }
                    return ResolvedInput(containing[0], "point")
                }
            }
        }
        val focused = device.findObject(By.focused(true).clazz(INPUT_CLASS_PATTERN))
            ?: throw NoTextInputTargetException(
                "NO_TEXT_INPUT_TARGET: no text input is focused and no target was provided; app-wide blind typing was removed"
            )
        return ResolvedInput(focused, "focused")
    }

    private fun verifyInput(cmd: JSONObject): JSONObject {
        val expected = cmd.optString("text")
        val recorded = recordedTypeTarget
        var target: UiObject2? = null
        var recordedNode: AccessibilityNodeInfo? = null
        var before: String? = null
        var lostVerdict = "target-lost"
        val operationToken = optionalString(cmd, "operationToken")
        if (operationToken != null) {
            if (recorded?.operationToken == operationToken) {
                target = recorded.target
                recordedNode = recorded.node
                before = recorded.before
            }
        } else {
            val candidates = inputCandidates()
            val descriptorAgrees = recorded != null && TextInputRecipe.recordedDescriptorAgrees(
                recorded.snapshotGeneration,
                recorded.snapshotNodeIndex,
                recorded.className,
                recorded.identifier,
                optionalInt(cmd, "snapshotGeneration"),
                optionalInt(cmd, "snapshotNodeIndex"),
                optionalString(cmd, "snapshotElementType"),
                optionalString(cmd, "snapshotIdentifier"),
            )
            if (recorded != null && descriptorAgrees) {
                if (recorded.target == null) {
                    // UiAutomator cannot re-find a not-visible input; read the node the write used.
                    recordedNode = recorded.node
                } else if (recorded.identifier != null) {
                    when (
                        val resolution = TextInputRecipe.resolveIdentifier(
                            targetIdentities(candidates),
                            recorded.className,
                            recorded.identifier,
                            null,
                            requireFrame = false,
                        )
                    ) {
                        is TextInputRecipe.TargetResolution.Unique -> target = candidates[resolution.index]
                        TextInputRecipe.TargetResolution.Ambiguous -> lostVerdict = "ambiguous"
                        TextInputRecipe.TargetResolution.Absent -> Unit
                    }
                } else {
                    val byRecord = candidates.filter {
                        (it.className ?: "") == recorded.className &&
                            objectIdentifier(it) == null &&
                            boundsMatch(it.visibleBounds, recorded.bounds)
                    }
                    when {
                        byRecord.size == 1 -> target = byRecord[0]
                        byRecord.size > 1 -> lostVerdict = "ambiguous"
                    }
                }
            }
            if (target == null && recordedNode == null && lostVerdict != "ambiguous") {
                val identifier = cmd.optString("snapshotIdentifier").ifBlank { null }
                val expectedClass = cmd.optString("snapshotElementType").ifBlank { null }
                val described = describedBounds(cmd)
                if (identifier != null) {
                    val frame = described?.let {
                        TextInputRecipe.TargetFrame(it.left, it.top, it.right, it.bottom)
                    }
                    when (
                        val resolution = TextInputRecipe.resolveIdentifier(
                            targetIdentities(candidates),
                            expectedClass,
                            identifier,
                            frame,
                            requireFrame = true,
                        )
                    ) {
                        is TextInputRecipe.TargetResolution.Unique -> target = candidates[resolution.index]
                        TextInputRecipe.TargetResolution.Ambiguous -> lostVerdict = "ambiguous"
                        TextInputRecipe.TargetResolution.Absent -> Unit
                    }
                } else if (described != null) {
                    val byFrame = candidates.filter {
                        (expectedClass == null || (it.className ?: "") == expectedClass) &&
                            boundsMatch(it.visibleBounds, described)
                    }
                    when {
                        byFrame.size == 1 -> target = byFrame[0]
                        byFrame.size > 1 -> lostVerdict = "ambiguous"
                    }
                }
            }
        }
        val bound = recordedNode ?: when (
            val binding = bindInputNode(
                target ?: return JSONObject().put("verifyVerdict", lostVerdict).put("verifyStable", false),
                requireFocused = false,
            )
        ) {
            is InputBinding.Bound -> binding.node
            InputBinding.Ambiguous ->
                return JSONObject().put("verifyVerdict", "ambiguous").put("verifyStable", false)
            InputBinding.Absent ->
                return JSONObject().put("verifyVerdict", "target-lost").put("verifyStable", false)
        }
        val secure = cmd.optBoolean("secureInput", false)
        var previous: TextInputRecipe.VerifyObservation? = null
        var verdict = "unreadable"
        var stable = false
        var shown: String? = null
        for (attempt in 0 until 3) {
            val read = readInput(bound)
            val observation = TextInputRecipe.verifyObservation(
                expected,
                read.text,
                read.hint,
                read.hintKnown,
                secure,
            )
            verdict = observation.verdict
            shown = read.text
            if (previous == observation) {
                stable = true
                break
            }
            previous = observation
            if (attempt < 2) SystemClock.sleep(150)
        }
        val result = JSONObject().put("verifyVerdict", verdict).put("verifyStable", stable)
        if (stable && TextInputRecipe.showsEarlierText(verdict, expected, before, shown)) {
            result.put("verifyUnchanged", true)
        }
        return result
    }

    // Story 10 (#391): read back from the ORIGINAL target node, never from
    // By.focused — ACTION_SET_TEXT can move focus as a side effect (OTP
    // auto-advance), and reading "whatever is focused now" would misread a
    // successful write as a rejection from the next empty field (codex P2
    // round-2). A node staled by a re-render yields null → UNVERIFIED.
    private data class InputRead(val text: String?, val hint: String?, val hintKnown: Boolean)

    private fun readInput(node: AccessibilityNodeInfo): InputRead {
        device.waitForIdle(500)
        val fresh = try {
            node.refresh()
        } catch (e: IllegalStateException) {
            false
        }
        val hintState = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
        return InputRead(
            text = TextInputRecipe.readableText(
                fresh,
                node.text?.toString(),
                if (hintState) node.isShowingHintText else null,
            ),
            hint = if (fresh && hintState) node.hintText?.toString() else null,
            hintKnown = fresh && hintState,
        )
    }

    private sealed interface InputBinding {
        data class Bound(val node: AccessibilityNodeInfo) : InputBinding
        data object Ambiguous : InputBinding
        data object Absent : InputBinding
    }

    // The resolved input's own accessibility node, which UiObject2 does not
    // expose: across the windows UiAutomator searches, exactly one visible node
    // with the input's class, identifier and visible bounds (and, before a
    // write, input focus). An incomplete traversal cannot prove uniqueness.
    // A layout still settling (the keyboard opening) gets a short retry.
    private fun bindInputNode(target: UiObject2, requireFocused: Boolean): InputBinding {
        val deadline = SystemClock.uptimeMillis() + 1_000L
        while (true) {
            val binding = matchInputNode(target, requireFocused)
            if (binding !is InputBinding.Absent || SystemClock.uptimeMillis() >= deadline) return binding
            SystemClock.sleep(100)
        }
    }

    private fun matchInputNode(target: UiObject2, requireFocused: Boolean): InputBinding {
        val roots = windowRoots()
        val className: String
        val identifier: String?
        val visible: Rect
        val display: Rect
        try {
            className = target.className.orEmpty()
            identifier = objectIdentifier(target)
            visible = Rect(target.visibleBounds)
            val displayId = target.displayId
            display = Rect(0, 0, device.getDisplayWidth(displayId), device.getDisplayHeight(displayId))
        } catch (e: StaleObjectException) {
            return InputBinding.Absent
        }
        val matches = mutableListOf<AccessibilityNodeInfo>()
        val stack = ArrayDeque<AccessibilityNodeInfo>()
        roots.forEach { stack.addLast(it) }
        var visited = 0
        while (stack.isNotEmpty() && visited++ < 20_000) {
            val node = stack.removeLast()
            // UiAutomator's own search never enters an invisible subtree.
            if (!node.isVisibleToUser) {
                node.recycle()
                continue
            }
            for (index in 0 until node.childCount) {
                node.getChild(index)?.let { stack.addLast(it) }
            }
            val nodeIdentifier = normalizeIdentifier(node.viewIdResourceName.orEmpty())
                .ifBlank { node.contentDescription?.toString().orEmpty() }
                .ifBlank { null }
            val same = node.className?.toString().orEmpty() == className &&
                nodeIdentifier == identifier &&
                (!requireFocused || node.isFocused) &&
                visibleBoundsInScreen(node, display, trimScrollableParent = true) == visible
            if (same) matches.add(node) else node.recycle()
        }
        val complete = ExactPressSafety.traversalComplete(stack.size)
        while (stack.isNotEmpty()) stack.removeLast().recycle()
        if (!complete || matches.size > 1) {
            matches.forEach { it.recycle() }
            return InputBinding.Ambiguous
        }
        return matches.singleOrNull()?.let { InputBinding.Bound(it) } ?: InputBinding.Absent
    }

    // UiDevice.pressKeyCode's key events without its debug line, which names
    // every keycode and would let a typed value be rebuilt from logcat.
    private fun injectKey(keyCode: Int, metaState: Int) {
        device.waitForIdle()
        guardKey()
        sendKey(keyCode, metaState, SystemClock.uptimeMillis())
    }

    private fun sendKey(keyCode: Int, metaState: Int, time: Long): Boolean {
        val automation = instrumentation.uiAutomation
        for (action in intArrayOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) {
            val event = KeyEvent(
                time,
                time,
                action,
                keyCode,
                0,
                metaState,
                KeyCharacterMap.VIRTUAL_KEYBOARD,
                0,
                0,
                InputDevice.SOURCE_KEYBOARD,
            )
            if (!gate.counted(Primitive.KEY) { automation.injectInputEvent(event, true) }) return false
        }
        return true
    }

    private fun drag(cmd: JSONObject): JSONObject {
        val x1 = cmd.optDouble("x1", cmd.optDouble("x")).roundToInt()
        val y1 = cmd.optDouble("y1", cmd.optDouble("y")).roundToInt()
        val x2 = cmd.getDouble("x2").roundToInt()
        val y2 = cmd.getDouble("y2").roundToInt()
        val steps = durationToSteps(cmd.optInt("durationMs", 300))
        guardTouch(QaHierarchy.Bounds(minOf(x1, x2), minOf(y1, y2), maxOf(x1, x2) + 1, maxOf(y1, y2) + 1))
        val ok = gate.counted(Primitive.DRAG) { device.swipe(x1, y1, x2, y2, steps) }
        return JSONObject().put("x1", x1).put("y1", y1).put("x2", x2).put("y2", y2).put("durationMs", cmd.optInt("durationMs", 300)).put("dragged", ok)
    }

    private fun longPress(cmd: JSONObject): JSONObject {
        val x = cmd.getDouble("x").roundToInt()
        val y = cmd.getDouble("y").roundToInt()
        val durationMs = cmd.optInt("durationMs", 600)
        val kbStart = SystemClock.uptimeMillis()
        val kb = applyKeyboardGuard(cmd, x, y)
        val kbMs = SystemClock.uptimeMillis() - kbStart
        guardPoint(x, y)
        val ok = gate.counted(Primitive.PRESS) { device.swipe(x, y, x, y, durationToSteps(durationMs)) }
        return JSONObject().put("x", x).put("y", y).put("durationMs", durationMs).put("pressed", ok)
            .put("keyboardGuard", kb).put("keyboardGuardMs", kbMs)
    }

    private fun pinch(cmd: JSONObject): JSONObject {
        val scale = cmd.optDouble("scale", 1.0)
        // Under the input edge the gesture and its guard share the app's own default-display root and the area the pointers touch.
        val edge = inputEdge.get()
        val root = device.findObject(edge?.let { By.pkg(it.app).displayId(Display.DEFAULT_DISPLAY).depth(0) } ?: By.depth(0))
            ?: edge?.let(::edgeBlocked)
            ?: throw IllegalStateException("No root object available for pinch")
        root.setGestureMarginPercentage(AndroidInputFront.PINCH_MARGIN)
        // UIAutomator's pinchOpen/pinchClose take a Float ratio (0.0-1.0)
        // representing the percentage of the object's diagonal length.
        // The local `percent` (1-100, derived from `abs(scale - 1.0) * 100`)
        // is converted to that ratio by dividing by 100f.
        val percent = max(1, (abs(scale - 1.0) * 100).roundToInt()).coerceAtMost(100)
        val ratio = percent / 100f
        val area = root.visibleBounds
        guardTouch(AndroidInputFront.pinchArea(QaHierarchy.Bounds(area.left, area.top, area.right, area.bottom)))
        if (scale >= 1.0) {
            gate.counted(Primitive.PINCH) { root.pinchOpen(ratio, 500) }
        } else {
            gate.counted(Primitive.PINCH) { root.pinchClose(ratio, 500) }
        }
        return JSONObject().put("scale", scale).put("percent", percent)
    }

    private fun findText(cmd: JSONObject): JSONObject {
        val text = cmd.optString("text")
        val exact = cmd.optBoolean("exact", false)
        val obj = findByTextOrId(text, exact)
            ?: return JSONObject().put("found", false).put("text", text)

        return try {
            JSONObject()
                .put("found", true)
                .put("text", text)
                .put("node", uiObjectToJson(obj))
        } catch (e: StaleObjectException) {
            JSONObject().put("found", false).put("text", text).put("stale", true)
        }
    }

    private fun screenshot(): JSONObject {
        val file = File(instrumentation.targetContext.cacheDir, "qaren-android-runner-screenshot.png")
        if (!device.takeScreenshot(file)) {
            throw IllegalStateException("UiDevice.takeScreenshot returned false")
        }
        val base64 = Base64.encodeToString(file.readBytes(), Base64.NO_WRAP)
        return JSONObject().put("pngBase64", base64)
    }

    private fun findByTextOrId(query: String, exact: Boolean): UiObject2? {
        val safe = Pattern.quote(query)
        // Anchor at start; require explicit `:id/` separator; match query as the
        // complete id-name (no suffix bleed-through like `cancel_submit` matching `submit`).
        val idPattern = Pattern.compile("^[^:]+:id/$safe$")
        return device.findObject(By.res(idPattern))
            ?: device.findObject(By.desc(query))
            ?: device.findObject(By.text(query))
            ?: if (exact) null else device.findObject(By.textContains(query))
    }

    private fun uiObjectToJson(obj: UiObject2): JSONObject {
        val b = obj.visibleBounds
        return JSONObject()
            .put("type", obj.className ?: "")
            .put("label", obj.text ?: obj.contentDescription ?: "")
            .put("identifier", obj.resourceName?.let { normalizeIdentifier(it) } ?: "")
            .put("rect", JSONObject().put("x", b.left).put("y", b.top).put("width", b.width()).put("height", b.height()))
            .put("hittable", HittableSemantics.fromFoundObject(obj.isEnabled, b.width(), b.height()))
    }

    private fun parseBounds(raw: String?): Rect? {
        if (raw.isNullOrBlank()) return null
        val match = Regex("""\[(\d+),(\d+)]\[(\d+),(\d+)]""").find(raw) ?: return null
        val (l, t, r, b) = match.destructured
        return Rect(l.toInt(), t.toInt(), r.toInt(), b.toInt())
    }

    private fun normalizeIdentifier(resourceId: String): String =
        QaHierarchy.normalizeIdentifier(resourceId)

    private fun durationToSteps(durationMs: Int): Int {
        return (durationMs / 5).coerceIn(1, 200)
    }

    private fun error(code: String, message: String, reason: String? = null): JSONObject {
        val error = JSONObject().put("code", code).put("message", message)
        if (reason != null) error.put("reason", reason)
        return JSONObject().put("ok", false).put("error", error)
    }
}
