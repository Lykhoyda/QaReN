/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import dev.lykhoyda.qaren.androidrunner.QaHierarchy.Bounds
import kotlin.math.abs
import kotlin.math.ceil

/**
 * Whether the screen shows a control or a word that accessibility lists as visible, judged from pixels.
 *
 * AccessibilityNodeInfo.drawingOrder cannot answer this. Android sorts siblings by elevation for it, while
 * React Native paints and hit-tests them in child order, so a sheet painted over an elevated tab bar is
 * reported below it. A plain view that takes the touch is not clickable either, and looks like a
 * see-through container in the tree.
 *
 * Every rule here errs toward "not hidden". A refused tap needs the target's own text missing from a
 * screenshot that does show other text of the same window. A word is called missing only where nothing else
 * can explain its flat area.
 */
object PaintedCover {
    enum class Content { NONE, IMAGE, INK }

    /** [whole]: the screen rect shows the node's full size, not the strip a viewport left of it. */
    data class Node(
        val parent: Int?,
        val rect: Bounds,
        val visible: Boolean,
        val content: Content,
        val whole: Boolean = true,
        val password: Boolean = false,
    )

    /** Why words are without an answer although the screen may show them: another look can tell. */
    enum class Missed(val wire: String) {
        PICTURE_FAILED("picture-failed"),
        MOVED("moved"),
        BAR_PLACE_UNKNOWN("bar-place-unknown"),
    }

    /** By node index, true for a word the screen shows and false for one it does not. A word in doubt has no entry. */
    data class Words(val painted: Map<Int, Boolean> = emptyMap(), val missed: Missed? = null)

    class Pixels(val width: Int, val height: Int, private val argb: IntArray) {
        init {
            require(argb.size == width * height)
        }

        internal fun differ(x: Int, y: Int, otherX: Int, otherY: Int): Boolean {
            val a = argb[y * width + x]
            val b = argb[otherY * width + otherX]
            return CHANNEL_SHIFTS.any { abs((a shr it and 0xFF) - (b shr it and 0xFF)) > EDGE }
        }

        internal fun black(area: Bounds): Boolean = (area.top until area.bottom).all { y ->
            (area.left until area.right).all { x -> argb[y * width + x] == BLACK }
        }
    }

    // Antialiasing spreads a glyph's edge over about two pixels; a gradient or shadow stays under the step.
    private const val EDGE = 12
    private const val STEP = 2
    private const val MIN_SIDE = 8

    // A one-dp border on a dense screen, with its antialiasing.
    private const val OUTLINE = 4
    private val CHANNEL_SHIFTS = intArrayOf(16, 8, 0)
    private const val BLACK = 0xFF000000.toInt()

    // Android lists no window for the navigation handle, nor for a tablet's launcher bar that is put away. Both are
    // painted over the app inside the last 32 dp. The strip that can never prove a word missing is the wider one no
    // Scroll until drag enters, so the core and the runner cut at the same line.
    private const val HANDLE_DP = 32
    private const val EDGE_DP = 48

    fun contentOf(className: String?, text: String?): Content = when {
        !text.isNullOrBlank() -> Content.INK
        className == null -> Content.NONE
        className.endsWith(".SvgView") -> Content.INK
        className.contains("Image") -> Content.IMAGE
        else -> Content.NONE
    }

    /**
     * The node that hides [target], or null when the pixels do not prove it hidden. [capture] runs only when
     * the tree leaves a refusal possible, because a screenshot is slow, and never without [screenshotAllowed]:
     * a run that withholds screenshots for privacy misses these covers instead.
     */
    fun coverOf(nodes: List<Node>, target: Int, screenshotAllowed: Boolean, capture: () -> Pixels?): Int? {
        if (!screenshotAllowed) return null
        val frame = nodes[target].rect
        val lineage = BooleanArray(nodes.size)
        var ancestor: Int? = target
        while (ancestor != null) {
            lineage[ancestor] = true
            ancestor = nodes[ancestor].parent
        }
        val own = BooleanArray(nodes.size)
        // Parents precede their children in the list.
        for (index in nodes.indices) own[index] = index == target || nodes[index].parent?.let { own[it] } == true

        val unrelated = nodes.indices.filter { !lineage[it] && !own[it] && nodes[it].visible && !nodes[it].rect.isEmpty }
        val holders = unrelated.filter { nodes[it].rect.holds(frame) }
        val content = nodes.indices.filter { own[it] && nodes[it].visible && nodes[it].content != Content.NONE }
        if (holders.isEmpty() || content.none { nodes[it].judgeable }) return null

        val pixels = capture() ?: return null
        val screen = Bounds(0, 0, pixels.width, pixels.height)
        var blank = false
        for (index in content) {
            val node = nodes[index]
            val shown = node.rect.within(screen)
            val crossing = unrelated.map { nodes[it] }.filter {
                it.rect.intersects(shown) && (!it.rect.holds(shown) || it.content != Content.NONE)
            }
            when (paint(shown, crossing, pixels)) {
                Paint.EDGES -> return null
                Paint.FLAT -> if (node.judgeable && shown == node.rect) blank = true
                Paint.UNJUDGED -> Unit
            }
        }
        if (!blank) return null

        // A secure window captures as black, so other text has to show up in the same picture.
        val control = unrelated.any { index ->
            nodes[index].content == Content.INK && !nodes[index].rect.intersects(frame) &&
                paint(nodes[index].rect.within(screen), emptyList(), pixels) == Paint.EDGES
        }
        if (!control) return null

        // A buried background holds the target too, but only the view on top shows its own border.
        return holders.filter { bordered(nodes[it].rect, pixels) }.minByOrNull { nodes[it].rect.area }
            ?: borderless(nodes, holders, lineage)
    }

    /**
     * Which of the words the tree reports the screen shows. Android lists a childless full-screen view before a
     * full-screen list, over it or under it, so only the list's own words tell a cover from an empty container.
     *
     * [inFront] gives the frames of the listed windows in front of a node's own window: what they paint is not that
     * window's. [statusBar] gives the height of the shown status bar, 0 for none and null when it cannot be read. It is
     * not taken from the window list, because Android leaves the bar out while System UI stands still and shows its
     * clock all the same. It is asked before and after [capture], and [frameAfter] reads a word's frame again, since
     * the bar or the list may move meanwhile. [capture] never runs without [allowed] or with a password field in the
     * tree.
     */
    fun wordsShown(
        nodes: List<Node>,
        display: Bounds,
        density: Float,
        allowed: Boolean,
        inFront: (Int) -> List<Bounds>,
        statusBar: () -> Int?,
        frameAfter: (Int) -> Bounds?,
        capture: () -> Pixels?,
    ): Words {
        if (!allowed || nodes.any { it.password }) return Words()
        val words = nodes.indices.filter { index ->
            nodes[index].visible && nodes[index].judgeable && inFront(index).none { it.intersects(nodes[index].rect) } &&
                !crossed(nodes, index)
        }
        if (words.isEmpty()) return Words()
        val before = statusBar() ?: return Words(missed = Missed.BAR_PLACE_UNKNOWN)
        // A picture of another size shows the screen in another rotation than the frames.
        val pixels = capture()?.takeIf { it.width == display.right && it.height == display.bottom }
            ?: return Words(missed = Missed.PICTURE_FAILED)
        val after = statusBar() ?: return Words(missed = Missed.BAR_PLACE_UNKNOWN)
        val bar = display.copy(bottom = display.top + maxOf(before, after))
        val handle = display.bottom - ceil(HANDLE_DP * density).toInt()
        val edge = display.bottom - ceil(EDGE_DP * density).toInt()

        val paints = words.filter { !nodes[it].rect.intersects(bar) }.associateWith { index ->
            val rect = nodes[index].rect
            val area = rect.copy(bottom = minOf(rect.bottom, handle))
            if (area.height < MIN_SIDE || !display.holds(area)) Paint.UNJUDGED else paint(area, emptyList(), pixels)
        }
        val shown = paints.filterValues { it == Paint.EDGES }.keys
        // A secure window captures as pure black, so there another word of that window has to show.
        val readable = shown.map { window(nodes, it) }.toSet()
        val missing = paints.filterValues { it == Paint.FLAT }.keys.filter { index ->
            val rect = nodes[index].rect
            rect.bottom <= edge && (window(nodes, index) in readable || !pixels.black(rect))
        }
        val (still, moved) = missing.partition { frameAfter(it) == nodes[it].rect }
        return Words(shown.associateWith { true } + still.associateWith { false }, Missed.MOVED.takeIf { moved.isNotEmpty() })
    }

    private fun lineage(nodes: List<Node>, index: Int) = generateSequence(index) { nodes[it].parent }
    private fun window(nodes: List<Node>, index: Int) = lineage(nodes, index).last()

    // A view beside the word's own branch cuts it or has content. What the picture has there may be that view's, and
    // a word such a view hides must not be charged to a larger one behind both.
    private fun crossed(nodes: List<Node>, word: Int): Boolean {
        val rect = nodes[word].rect
        val own = lineage(nodes, word).toSet()
        return nodes.indices.any { index ->
            val node = nodes[index]
            node.visible && node.rect.intersects(rect) && (node.content != Content.NONE || !node.rect.holds(rect)) &&
                index !in own && lineage(nodes, index).let { word !in it && it.last() == own.last() }
        }
    }

    // A view that blends into what surrounds it: part of the screen first, since a see-through wrapper is
    // usually as large as the window, and not a part of the target's own bar or card.
    private fun borderless(nodes: List<Node>, holders: List<Int>, lineage: BooleanArray): Int? {
        fun ancestors(index: Int) = generateSequence(nodes[index].parent) { nodes[it].parent }
        val window = nodes[0].rect
        val parts = holders.filter { index ->
            !nodes[index].rect.holds(window) &&
                ancestors(index).firstOrNull { lineage[it] }?.let { nodes[it].rect.holds(window) } == true
        }
        val inner = parts.minByOrNull { nodes[it].rect.area }
            ?: return holders.maxWithOrNull(compareBy<Int> { nodes[it].rect.area }.thenBy { it })
        return ancestors(inner).lastOrNull { it in parts } ?: inner
    }

    private val Node.judgeable
        get() = content == Content.INK && whole && rect.width >= MIN_SIDE && rect.height >= MIN_SIDE

    private enum class Paint { EDGES, FLAT, UNJUDGED }

    // An edge under a crossing view may be that view's or the target's, so it proves neither. The outline of
    // one without content is its own.
    private fun paint(area: Bounds, crossing: List<Node>, pixels: Pixels): Paint {
        if (area.isEmpty) return Paint.UNJUDGED
        var unclear = false
        fun shows(x: Int, y: Int, otherX: Int, otherY: Int): Boolean {
            if (!pixels.differ(x, y, otherX, otherY)) return false
            if (crossing.any { it.content == Content.NONE && it.rect.outlines(x, y) && it.rect.outlines(otherX, otherY) }) return false
            if (crossing.none { it.rect.near(x, y, STEP) || it.rect.near(otherX, otherY, STEP) }) return true
            unclear = true
            return false
        }
        for (y in area.top until area.bottom) {
            for (x in area.left until area.right) {
                if (x + STEP < area.right && shows(x, y, x + STEP, y)) return Paint.EDGES
                if (y + STEP < area.bottom && shows(x, y, x, y + STEP)) return Paint.EDGES
            }
        }
        return if (unclear) Paint.UNJUDGED else Paint.FLAT
    }

    // One straight side of the view, corners left out for rounding, stands out from what lies beyond it.
    private fun bordered(rect: Bounds, pixels: Pixels): Boolean {
        val xs = rect.left + rect.width / 4 until rect.right - rect.width / 4
        val ys = rect.top + rect.height / 4 until rect.bottom - rect.height / 4
        fun row(outside: Int, inside: Int) = outside >= 0 && inside >= 0 && outside < pixels.height && inside < pixels.height &&
            xs.mostly { it in 0 until pixels.width && pixels.differ(it, outside, it, inside) }
        fun column(outside: Int, inside: Int) = outside >= 0 && inside >= 0 && outside < pixels.width && inside < pixels.width &&
            ys.mostly { it in 0 until pixels.height && pixels.differ(outside, it, inside, it) }
        return row(rect.top - STEP, rect.top + STEP) || row(rect.bottom + STEP - 1, rect.bottom - STEP - 1) ||
            column(rect.left - STEP, rect.left + STEP) || column(rect.right + STEP - 1, rect.right - STEP - 1)
    }

    // Content behind the border can match the view's colour for part of its length.
    private fun IntRange.mostly(test: (Int) -> Boolean) = !isEmpty() && count(test) * 5 >= count() * 4

    private val Bounds.width get() = right - left
    private val Bounds.height get() = bottom - top
    private val Bounds.area get() = width.toLong() * height

    private fun Bounds.holds(other: Bounds) =
        left <= other.left && top <= other.top && right >= other.right && bottom >= other.bottom

    private fun Bounds.near(x: Int, y: Int, margin: Int) =
        x >= left - margin && x < right + margin && y >= top - margin && y < bottom + margin

    private fun Bounds.outlines(x: Int, y: Int) = near(x, y, OUTLINE) && !near(x, y, -OUTLINE)

    private fun Bounds.within(other: Bounds) =
        Bounds(maxOf(left, other.left), maxOf(top, other.top), minOf(right, other.right), minOf(bottom, other.bottom)).collapsed()
}
