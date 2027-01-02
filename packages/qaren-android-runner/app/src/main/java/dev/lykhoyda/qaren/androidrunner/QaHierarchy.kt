/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

/**
 * The QA snapshot shape, assembled from one live traversal of the accessibility
 * windows. Framework-free so it is unit-testable on the JVM: the dispatcher
 * copies `AccessibilityWindowInfo`/`AccessibilityNodeInfo` into [RawWindow]/[RawNode].
 *
 * App mode: `[0] Application` (display), one `Window` per app-package
 * application window bottom to top, each followed by its tree in pre-order,
 * then a synthetic `Keyboard` child of Application with the input-method
 * window's bounds. A window of another package above the app that intersects
 * it, or a system dialog owner's window standing in for the app's window,
 * becomes the snapshot under a synthetic `[0] Alert` root instead, as an iOS
 * system alert does. A proven app-owned native alert keeps the app tree and
 * adds the index of its synthetic Window as a QA snapshot fact.
 */
object QaHierarchy {
    const val MAX_NODES = 600
    const val SYSTEM_UI_PACKAGE = "com.android.systemui"
    private const val FRONT_POLL_MS = 50L

    // The packages whose front window is a system dialog: the permission controllers and the framework.
    val SYSTEM_DIALOG_OWNERS = setOf(
        "com.google.android.permissioncontroller",
        "com.android.permissioncontroller",
        "android",
    )

    // Android's own text cursor and selection handles. The full id is the proof: [normalizeIdentifier]
    // drops the package, and an app may use the same short name.
    private val TEXT_HANDLE_IDS = setOf(
        "android:id/insertion_handle",
        "android:id/selection_start_handle",
        "android:id/selection_end_handle",
    )

    data class Bounds(val left: Int, val top: Int, val right: Int, val bottom: Int) {
        val isEmpty: Boolean get() = right <= left || bottom <= top
        val isInverted: Boolean get() = right < left || bottom < top

        // Android clips a scrolled-out node's far edge to the viewport but keeps its
        // true origin, which inverts the rect; it is still that node's empty clipped rect.
        fun collapsed(): Bounds = Bounds(left, top, maxOf(left, right), maxOf(top, bottom))

        fun contains(x: Int, y: Int): Boolean =
            !isEmpty && x >= left && x < right && y >= top && y < bottom

        fun intersects(other: Bounds): Boolean =
            !isEmpty && !other.isEmpty &&
                left < other.right && other.left < right &&
                top < other.bottom && other.top < bottom
    }

    enum class WindowKind { APPLICATION, INPUT_METHOD, SYSTEM, OTHER }

    data class RawNode(
        val className: String?,
        val text: String?,
        val contentDescription: String?,
        val viewIdResourceName: String?,
        val packageName: String?,
        val bounds: Bounds?,
        val enabled: Boolean,
        val visibleToUser: Boolean,
        val selected: Boolean,
        val checked: Boolean,
        val password: Boolean,
        // AccessibilityNodeInfo.isHeading, read on API 28 and later; false below.
        val heading: Boolean,
        // A null child vanished or could not be read; it is counted as dropped.
        val children: List<RawNode?>,
        val editable: Boolean = false,
        // AccessibilityNodeInfo.drawingOrder among its siblings, from 1; 0 when Android set none, null below API 24.
        val drawingOrder: Int? = null,
        // AccessibilityNodeInfo.isClickable: only an enabled, visible, clickable view takes a touch.
        val clickable: Boolean = false,
        // The live node the presence pass refreshes and re-reads; opaque to the pure rules.
        val handle: Any? = null,
        // AccessibilityNodeInfo.isFocused: the node holds input focus.
        val focused: Boolean = false,
        // AccessibilityNodeInfo.isScrollable: a navigation wrapper reported as a ScrollView says false.
        val scrollable: Boolean = false,
        // Read from one refreshed copy of this leaf, bound to its traversal parent.
        val sampled: Boolean = false,
        // The traversal parent's live node, kept with [handle] for the presence pass.
        val sampledParent: Any? = null,
        // [bounds] shows the node's full size, not the strip a viewport left of it.
        val whole: Boolean = true,
        // AccessibilityNodeInfo.inputType is set: a text field. Android can report a read-only one as not [editable], but an
        // EditText the app turned off stays [editable].
        val textField: Boolean = false,
    )

    data class RawWindow(
        val id: Int,
        val kind: WindowKind,
        val layer: Int,
        val packageName: String?,
        val bounds: Bounds,
        val root: RawNode? = null,
        val focused: Boolean = false,
        // The navigation bar of a device whose launcher draws it; see [isLauncherBar].
        val launcherBar: Boolean = false,
    )

    data class QaNode(
        val index: Int,
        val depth: Int,
        val parentIndex: Int?,
        val type: String,
        val label: String,
        val identifier: String,
        val packageName: String,
        val rect: Bounds,
        val enabled: Boolean,
        val hittable: Boolean,
        val checked: Boolean,
        val selected: Boolean,
        val secure: Boolean,
        val visibleToUser: Boolean,
        val heading: Boolean,
        // Presence facts. The QA snapshot also emits clickable for target resolution.
        val editable: Boolean = false,
        val hasText: Boolean = false,
        val drawingOrder: Int? = null,
        val clickable: Boolean = false,
        val windowId: Int? = null,
        val source: RawNode? = null,
        val focused: Boolean = false,
        // Emitted for every node; not a presence fact and not part of any screen-change comparison.
        val scrollable: Boolean = false,
        val textHandle: Boolean = false,
        // The view has no resource id, so [identifier] is its content description, which several views may share.
        val identifierIsLabel: Boolean = false,
        // [label] is the view's own text: no content description, and no value or placeholder of a text field.
        val ownText: Boolean = false,
        // The view shows text that is no [ownText], such as a password or a read-only field's value: a place a view can
        // hide, not words to read. Every text that is not [editable] is one of the two, however strict [ownText] is.
        val frameOnlyText: Boolean = false,
    )

    sealed interface Front {
        val keyboard: RawWindow?

        data class App(val windows: List<RawWindow>, override val keyboard: RawWindow?) : Front
        data class Alert(val window: RawWindow, override val keyboard: RawWindow?) : Front
    }

    sealed interface DialogMatch {
        // The button's child-index path from its window's root, so the live node is re-read before the tap.
        data class Button(val windowId: Int, val path: List<Int>, val label: String) : DialogMatch
        data class Refused(val code: String, val message: String) : DialogMatch
    }

    data class Assembled(
        val nodes: List<QaNode>,
        val droppedNodes: Int,
        val truncated: Boolean,
        val keyboardVisible: Boolean,
        // Exactly one app window and no foreign window in front (read by presence capture).
        val eligible: Boolean,
        val appAlertWindowIndex: Int? = null,
    )

    fun normalizeIdentifier(resourceId: String): String =
        resourceId.substringAfter(":id/", resourceId).substringAfterLast("/")

    enum class ImeState(val wire: String) { ABSENT("absent"), SHOWN("shown"), UNKNOWN("unknown") }

    /** The app's one top window when it holds input focus with real bounds; null otherwise. */
    fun focusedTop(app: Front.App): RawWindow? {
        val top = app.windows.lastOrNull() ?: return null
        return top.takeIf { it.focused && !it.bounds.isEmpty && app.windows.count { w -> w.layer == top.layer } == 1 }
    }

    /**
     * The input method's state for the app in front, from window metadata alone. Absent needs a readable
     * inventory, the app alone in front with its focused top window, and no input-method window at all;
     * an input-method window without real bounds is never read as shown or absent.
     */
    fun imeState(windows: List<RawWindow>?, appPackage: String): ImeState {
        if (windows == null) return ImeState.UNKNOWN
        val app = front(windows, appPackage) as? Front.App ?: return ImeState.UNKNOWN
        if (focusedTop(app) == null) return ImeState.UNKNOWN
        val ime = windows.filter { it.kind == WindowKind.INPUT_METHOD }
        if (ime.isEmpty()) return ImeState.ABSENT
        if (ime.any { it.bounds.isEmpty }) return ImeState.UNKNOWN
        return ImeState.SHOWN
    }

    /**
     * Whether [window] is the navigation bar where the launcher draws it instead of SystemUI, as on every
     * large screen and on some phones. [launcher] is the package the device's own settings give the bar to.
     * The launcher opens its app list, folders and menus over the app in system windows too, or stretches
     * the bar for them: those take focus or reach the display's middle. The bar's reported area can end
     * short of the display's edge, so the edge is no part of the proof.
     */
    fun isLauncherBar(window: RawWindow, launcher: String?, display: Bounds): Boolean =
        launcher != null && window.packageName == launcher && window.kind == WindowKind.SYSTEM && !window.focused &&
            !window.bounds.contains((display.left + display.right) / 2, (display.top + display.bottom) / 2)

    /** Which windows the snapshot reads, from window metadata alone; null when the app has no window. */
    fun front(windows: List<RawWindow>, appPackage: String): Front? {
        val appWindows = windows
            .filter { it.kind == WindowKind.APPLICATION && it.packageName == appPackage }
            .sortedBy { it.layer }
        val keyboard = windows
            .filter { it.kind == WindowKind.INPUT_METHOD && !it.bounds.isEmpty }
            .maxByOrNull { it.layer }
        val top = appWindows.lastOrNull()
            ?: return standInDialog(windows)?.let { Front.Alert(it, keyboard) }
        val foreign = windows
            .filter {
                (it.kind == WindowKind.APPLICATION || it.kind == WindowKind.SYSTEM) &&
                    it.packageName != appPackage &&
                    it.packageName != SYSTEM_UI_PACKAGE &&
                    !it.launcherBar &&
                    it.layer > top.layer &&
                    it.bounds.intersects(top.bounds)
            }
            .maxByOrNull { it.layer }
        return if (foreign != null) Front.Alert(foreign, keyboard) else Front.App(appWindows, keyboard)
    }

    /**
     * [front], waiting out the moment a closing full-screen window of the app is still listed with its
     * root already gone, before Android lists the app's window behind it again. A named application
     * window of another package ends the wait at once: the app is not coming back by itself.
     */
    fun awaitFront(
        appPackage: String,
        budgetMs: Long,
        now: () -> Long,
        sleep: (Long) -> Unit,
        windows: () -> List<RawWindow>,
    ): Front? {
        val deadline = now() + budgetMs
        while (true) {
            val listed = windows()
            front(listed, appPackage)?.let { return it }
            val left = deadline - now()
            if (left <= 0 || listed.any { it.kind == WindowKind.APPLICATION && it.packageName != null }) return null
            sleep(minOf(FRONT_POLL_MS, left))
        }
    }

    /**
     * The bottom edge of the status bar in front of the app, null when none is shown. The touch guard
     * refuses a swipe that crosses it. SystemUI owns the notification shade too, so a window that
     * reaches past the display's middle is not a bar.
     */
    fun statusBarBottom(windows: List<RawWindow>, appPackage: String, display: Bounds): Int? {
        val app = (front(windows, appPackage) as? Front.App)?.windows?.last() ?: return null
        return windows
            .filter {
                it.kind == WindowKind.SYSTEM && it.packageName == SYSTEM_UI_PACKAGE && it.layer > app.layer &&
                    !it.bounds.isEmpty && it.bounds.top <= display.top &&
                    it.bounds.left <= display.left && it.bounds.right >= display.right &&
                    it.bounds.bottom <= (display.top + display.bottom) / 2
            }
            .maxOfOrNull { it.bounds.bottom }
    }

    // Android drops a window that a touch-modal window in front of it covers, so a system dialog
    // owner's application window with no app window listed is the dialog standing in for the app.
    private fun standInDialog(windows: List<RawWindow>): RawWindow? =
        windows.filter { it.kind == WindowKind.APPLICATION }.maxByOrNull { it.layer }
            ?.takeIf { it.packageName in SYSTEM_DIALOG_OWNERS }

    /**
     * The one enabled node whose text equals a requested label, in a front alert window owned by one of
     * [owners]. A label exposed only as a content description is no match: it is never tapped by coordinates.
     */
    fun dialogMatch(front: Front?, labels: List<String>, owners: Set<String>): DialogMatch {
        val alert = front as? Front.Alert
        if (alert == null || alert.window.packageName !in owners) {
            return DialogMatch.Refused("NO_SYSTEM_DIALOG", "no system dialog is in front of the app")
        }
        val found = mutableListOf<Pair<List<Int>, String>>()
        val pending = ArrayDeque<Pair<RawNode?, List<Int>>>()
        pending.addLast(alert.window.root to emptyList())
        while (pending.isNotEmpty()) {
            val (raw, path) = pending.removeLast()
            if (raw == null) continue
            val text = raw.text
            if (raw.enabled && text != null && text in labels) found.add(path to text)
            raw.children.forEachIndexed { index, child -> pending.addLast(child to path + index) }
        }
        return when (found.size) {
            0 -> DialogMatch.Refused("NO_SYSTEM_DIALOG", "the system dialog has no enabled button with a requested label")
            1 -> DialogMatch.Button(alert.window.id, found[0].first, found[0].second)
            else -> DialogMatch.Refused("TARGET_AMBIGUOUS", "the system dialog has ${found.size} buttons with a requested label")
        }
    }

    /** The tapped alert is closed once the app is in front again and that alert window is gone. */
    fun closed(before: Front.Alert, after: List<RawWindow>, appPackage: String): Boolean =
        front(after, appPackage) is Front.App && after.none { it.id == before.window.id }

    // Panel resources prove a native AlertDialog. Window geometry and button text alone
    // also occur in app screens and popup windows. AppCompat merges its panel IDs into the app.
    private fun appAlertWindow(app: Front.App, appPackage: String): RawWindow? {
        val top = app.windows.last()
        if (!top.focused || top.bounds.isEmpty || app.windows.count { it.layer == top.layer } != 1) return null
        val root = top.root ?: return null
        val pending = ArrayDeque<Triple<RawNode, String?, Boolean>>()
        pending.addLast(Triple(root, null, false))
        var visited = 0
        while (pending.isNotEmpty() && visited++ < MAX_NODES) {
            val (node, parentPanelOwner, withinButtons) = pending.removeFirst()
            if (node.packageName != appPackage) continue
            val panelOwner = when (node.viewIdResourceName) {
                "android:id/parentPanel" -> "android"
                "$appPackage:id/parentPanel" -> appPackage
                else -> parentPanelOwner
            }
            val buttons = withinButtons ||
                (panelOwner != null && node.viewIdResourceName == "$panelOwner:id/buttonPanel")
            if (
                buttons && node.visibleToUser && node.className == "android.widget.Button" &&
                node.viewIdResourceName in ALERT_BUTTON_IDS
            ) return top
            for (child in node.children) {
                if (child != null) pending.addLast(Triple(child, panelOwner, buttons))
            }
        }
        return null
    }

    private val ALERT_BUTTON_IDS = setOf("android:id/button1", "android:id/button2", "android:id/button3")

    fun assemble(windows: List<RawWindow>, appPackage: String, display: Bounds): Assembled {
        val front = front(windows, appPackage)
            ?: return Assembled(emptyList(), 0, false, false, false)
        val appAlert = (front as? Front.App)?.let { appAlertWindow(it, appPackage) }
        var appAlertWindowIndex: Int? = null
        val out = Builder()
        when (front) {
            is Front.App -> {
                out.synthetic("Application", display, null, appPackage)
                front.windows.forEach { window ->
                    val index = out.synthetic("Window", window.bounds, 0, window.packageName.orEmpty(), window.id)
                    if (window === appAlert) appAlertWindowIndex = index
                    if (index != null) out.tree(window.root, index, window.id)
                }
            }
            is Front.Alert -> {
                out.synthetic("Alert", front.window.bounds, null, front.window.packageName.orEmpty(), front.window.id)
                out.tree(front.window.root, 0, front.window.id)
            }
        }
        front.keyboard?.let { out.synthetic("Keyboard", it.bounds, 0, it.packageName.orEmpty(), it.id) }
        return Assembled(
            nodes = out.nodes,
            droppedNodes = out.dropped,
            truncated = out.truncated,
            keyboardVisible = front.keyboard != null,
            eligible = front is Front.App && front.windows.size == 1,
            appAlertWindowIndex = appAlertWindowIndex,
        )
    }

    /**
     * The live accessibility tree a QA enumeration copies. The dispatcher adapts the platform
     * nodes; the copy, its budget and its leaf sampling stay framework-free.
     */
    interface LiveTree<N : Any> {
        fun childCount(node: N): Int
        fun child(parent: N, index: Int): N?

        // The selection fields only: no text or description is read.
        fun shape(node: N): LeafShape

        // One owned copy of [node], refreshed once; null when the refresh fails or throws.
        fun refreshedCopy(node: N): N?
        fun parent(node: N): N?

        // Platform node equality: the same source node in the same window.
        fun sameSource(a: N, b: N): Boolean
        fun raw(node: N, children: List<RawNode?>, handle: N?): RawNode

        // Ends this enumeration's ownership of a node it does not retain.
        fun release(node: N)
    }

    data class LeafShape(
        val packageName: String?,
        val windowId: Int,
        val className: String?,
        val resourceName: String?,
        val childCount: Int,
        val visibleToUser: Boolean,
        val editable: Boolean,
        val password: Boolean,
    )

    const val REFRESHED_LEAF_CLASS = "android.widget.TextView"

    /**
     * A visible, app-owned, resource-identified, noneditable, nonpassword TextView leaf of a selected app
     * window: the one shape whose text a QA read refreshes before copying it.
     */
    fun refreshesLeaf(shape: LeafShape, appPackage: String, windowId: Int): Boolean =
        shape.packageName == appPackage && shape.windowId == windowId && shape.visibleToUser &&
            shape.className == REFRESHED_LEAF_CLASS && !shape.resourceName.isNullOrBlank() &&
            shape.childCount == 0 && !shape.editable && !shape.password

    /**
     * The time one request may spend sampling leaves, shared across its windows and enumerations, and
     * the request's own uptime deadline. A sample that ends at either limit is not used.
     */
    class SampleAllowance(
        private val totalNanos: Long,
        private val nanos: () -> Long,
        private val uptimeMs: () -> Long,
        private val deadlineUptimeMs: Long?,
    ) {
        private var spent = 0L
        var exhausted = false
            private set

        private fun limited(): Boolean =
            spent >= totalNanos || (deadlineUptimeMs != null && uptimeMs() >= deadlineUptimeMs)

        /** The sample's start, or null when no further sample may start. */
        fun begin(): Long? {
            if (exhausted || limited()) {
                exhausted = true
                return null
            }
            return nanos()
        }

        /** Charges the sample; false when it reached a limit and must be discarded. */
        fun end(start: Long): Boolean {
            spent += nanos() - start
            if (limited()) exhausted = true
            return !exhausted
        }

        companion object {
            const val TOTAL_MS = 1_000L
        }
    }

    class CopyBudget(private val limit: Int) {
        private var used = 0
        var exhausted = false
            private set

        fun take(): Boolean {
            if (used >= limit) {
                exhausted = true
                return false
            }
            used += 1
            return true
        }
    }

    data class Enumerated(
        val windows: List<RawWindow>,
        val assembled: Assembled,
        val exhausted: Boolean,
        // A sampled leaf was lost: the tree carries its drop and grants no baseline or alert authority.
        val sampleFailed: Boolean = false,
    )

    /**
     * One traversal of the front windows from their live roots, sharing one child budget across them.
     * With [handles], every live child is kept for the presence pass and released by its owner.
     */
    fun <N : Any> enumerate(
        live: List<Pair<RawWindow, N?>>,
        appPackage: String,
        display: Bounds,
        tree: LiveTree<N>,
        handles: MutableList<N>?,
        allowance: SampleAllowance? = null,
    ): Enumerated? {
        val front = front(live.map { it.first }, appPackage) ?: return null
        val read = when (front) {
            is Front.App -> front.windows.map { it.id }.toSet()
            is Front.Alert -> setOf(front.window.id)
        }
        val copier = Copier(tree, CopyBudget(MAX_NODES + 1), handles, allowance?.let { SampleScope(appPackage, it) })
        val windows = live.map { (window, root) ->
            if (window.id in read && root != null) {
                window.copy(root = copier.copy(root, window.id.takeIf { front is Front.App }))
            } else {
                window
            }
        }
        return Enumerated(windows, assemble(windows, appPackage, display), copier.budget.exhausted, copier.sampleFailed)
    }

    /** One copy of a live subtree within the budget; a node that cannot be read is null (dropped). */
    fun <N : Any> copy(node: N, tree: LiveTree<N>, budget: CopyBudget): RawNode? =
        Copier(tree, budget, null, null).copy(node, null)

    private class SampleScope(val appPackage: String, val allowance: SampleAllowance)

    private class Copier<N : Any>(
        val tree: LiveTree<N>,
        val budget: CopyBudget,
        val handles: MutableList<N>?,
        val sampling: SampleScope?,
    ) {
        var sampleFailed = false
            private set

        // [windowId] names the selected app window whose eligible leaves are sampled.
        fun copy(node: N, windowId: Int?): RawNode? = try {
            val children = mutableListOf<RawNode?>()
            for (index in 0 until tree.childCount(node)) {
                if (!budget.take()) break
                val child = tree.child(node, index)
                children.add(child?.let { owned(it, node, windowId) })
            }
            tree.raw(node, children, if (handles != null) node else null)
        } catch (e: RuntimeException) {
            null
        }

        private fun owned(child: N, parent: N, windowId: Int?): RawNode? {
            if (handles != null) {
                handles.add(child)
                return read(child, parent, windowId)
            }
            return try {
                read(child, parent, windowId)
            } finally {
                tree.release(child)
            }
        }

        private fun read(child: N, parent: N, windowId: Int?): RawNode? {
            val scope = sampling
            if (scope == null || windowId == null) return copy(child, windowId)
            val shape = try {
                tree.shape(child)
            } catch (e: RuntimeException) {
                return null
            }
            if (!refreshesLeaf(shape, scope.appPackage, windowId)) return copy(child, windowId)
            return sample(child, parent, shape, scope, windowId).also { if (it == null) sampleFailed = true }
        }

        // One refreshed copy of the exact leaf, still eligible and still under its traversal parent.
        private fun sample(child: N, parent: N, shape: LeafShape, scope: SampleScope, windowId: Int): RawNode? {
            val start = scope.allowance.begin() ?: return null
            var accepted: RawNode? = null
            try {
                val copy = tree.refreshedCopy(child)
                if (copy != null) {
                    try {
                        val again = tree.shape(copy)
                        if (tree.sameSource(copy, child) && again.className == shape.className &&
                            again.resourceName == shape.resourceName && refreshesLeaf(again, scope.appPackage, windowId) &&
                            boundTo(copy, parent)
                        ) {
                            accepted = tree.raw(copy, emptyList(), handles?.let { child })
                                .copy(sampled = true, sampledParent = handles?.let { parent })
                        }
                    } finally {
                        tree.release(copy)
                    }
                }
            } catch (e: RuntimeException) {
                accepted = null
            }
            return accepted.takeIf { scope.allowance.end(start) }
        }

        private fun boundTo(copy: N, parent: N): Boolean {
            val current = tree.parent(copy) ?: return false
            return try {
                tree.sameSource(current, parent)
            } finally {
                tree.release(current)
            }
        }
    }

    fun confirmedAppAlertWindow(before: Assembled, after: Assembled): Int? {
        val index = before.appAlertWindowIndex ?: return null
        if (after.appAlertWindowIndex != index || after.truncated || after.droppedNodes != 0) return null
        val windowId = before.nodes[index].windowId ?: return null
        return index.takeIf { after.nodes[index].windowId == windowId }
    }

    private class Builder {
        val nodes = mutableListOf<QaNode>()
        var dropped = 0
        var truncated = false

        fun synthetic(type: String, bounds: Bounds, parent: Int?, packageName: String, windowId: Int? = null): Int? =
            add(
                parent,
                QaNode(
                    index = 0,
                    depth = 0,
                    parentIndex = null,
                    type = type,
                    label = "",
                    identifier = "",
                    packageName = packageName,
                    rect = bounds,
                    enabled = true,
                    hittable = false,
                    checked = false,
                    selected = false,
                    secure = false,
                    visibleToUser = true,
                    heading = false,
                    windowId = windowId,
                ),
            )

        fun tree(root: RawNode?, parent: Int, windowId: Int) {
            val pending = ArrayDeque<Pair<RawNode?, Int>>()
            pending.addLast(root to parent)
            while (pending.isNotEmpty() && !truncated) {
                val (raw, parentIndex) = pending.removeLast()
                if (raw == null) {
                    dropped += 1
                    continue
                }
                val node = node(raw)
                val kept = if (node == null) {
                    dropped += 1
                    parentIndex
                } else {
                    add(parentIndex, node.copy(windowId = windowId)) ?: return
                }
                for (child in raw.children.asReversed()) pending.addLast(child to kept)
            }
        }

        private fun add(parent: Int?, node: QaNode): Int? {
            if (nodes.size >= MAX_NODES) {
                truncated = true
                return null
            }
            val index = nodes.size
            nodes.add(
                node.copy(
                    index = index,
                    depth = parent?.let { nodes[it].depth + 1 } ?: 0,
                    parentIndex = parent,
                ),
            )
            return index
        }
    }

    /** One raw node's QA fields, or null when its bounds cannot be kept (counted as dropped). */
    fun node(raw: RawNode): QaNode? {
        val bounds = raw.bounds?.let { if (it.isInverted && !raw.visibleToUser) it.collapsed() else it }
        if (bounds == null || bounds.isInverted) return null
        val desc = raw.contentDescription.orEmpty()
        val resourceId = normalizeIdentifier(raw.viewIdResourceName.orEmpty())
        val fixedText = !raw.text.isNullOrBlank() && !raw.editable
        val ownText = fixedText && !raw.textField && !raw.password
        return QaNode(
            index = 0,
            depth = 0,
            parentIndex = null,
            type = raw.className.orEmpty(),
            label = raw.text.orEmpty().ifBlank { desc },
            identifier = resourceId.ifBlank { desc },
            packageName = raw.packageName.orEmpty(),
            rect = bounds,
            enabled = raw.enabled,
            hittable = HittableSemantics.fromSnapshotNode(raw.enabled, raw.visibleToUser),
            checked = raw.checked,
            selected = raw.selected,
            secure = raw.password,
            visibleToUser = raw.visibleToUser,
            heading = raw.heading,
            editable = raw.editable,
            hasText = !raw.text.isNullOrBlank(),
            drawingOrder = raw.drawingOrder,
            clickable = raw.clickable,
            source = raw,
            focused = raw.focused,
            scrollable = raw.scrollable,
            textHandle = raw.viewIdResourceName in TEXT_HANDLE_IDS,
            identifierIsLabel = resourceId.isBlank() && desc.isNotBlank(),
            ownText = ownText,
            frameOnlyText = fixedText && !ownText,
        )
    }
}
