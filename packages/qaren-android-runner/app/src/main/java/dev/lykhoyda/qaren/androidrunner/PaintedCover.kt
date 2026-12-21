/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import dev.lykhoyda.qaren.androidrunner.QaHierarchy.Bounds
import kotlin.math.abs

/**
 * Whether the screen shows a control that accessibility lists as visible, judged from pixels.
 *
 * AccessibilityNodeInfo.drawingOrder cannot answer this. Android sorts siblings by elevation for it, while
 * React Native paints and hit-tests them in child order, so a sheet painted over an elevated tab bar is
 * reported below it. A plain view that takes the touch is not clickable either, and looks like a
 * see-through container in the tree.
 *
 * Every rule here errs toward "not hidden": a refusal needs the target's own text missing from a
 * screenshot that does show other text of the same window.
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
    )

    class Pixels(val width: Int, val height: Int, private val argb: IntArray) {
        init {
            require(argb.size == width * height)
        }

        internal fun differ(x: Int, y: Int, otherX: Int, otherY: Int): Boolean {
            val a = argb[y * width + x]
            val b = argb[otherY * width + otherX]
            return CHANNEL_SHIFTS.any { abs((a shr it and 0xFF) - (b shr it and 0xFF)) > EDGE }
        }
    }

    // Antialiasing spreads a glyph's edge over about two pixels; a gradient or shadow stays under the step.
    private const val EDGE = 12
    private const val STEP = 2
    private const val MIN_SIDE = 8
    private val CHANNEL_SHIFTS = intArrayOf(16, 8, 0)

    fun contentOf(className: String?, text: String?): Content = when {
        !text.isNullOrBlank() -> Content.INK
        className == null -> Content.NONE
        className.endsWith(".SvgView") -> Content.INK
        className.contains("Image") -> Content.IMAGE
        else -> Content.NONE
    }

    /** The node that hides [target], or null when the pixels do not prove it hidden. */
    fun coverOf(nodes: List<Node>, target: Int, pixels: Pixels): Int? {
        val screen = Bounds(0, 0, pixels.width, pixels.height)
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
        if (holders.isEmpty()) return null

        var blank = false
        for (index in nodes.indices) {
            val node = nodes[index]
            if (!own[index] || !node.visible || node.content == Content.NONE) continue
            val shown = node.rect.within(screen)
            // An unrelated view paints its own edges here when it crosses this text or shows content over it.
            val crossing = unrelated.filter {
                nodes[it].rect.intersects(shown) && (!nodes[it].rect.holds(shown) || nodes[it].content != Content.NONE)
            }.map { nodes[it].rect }
            val judged = node.whole && shown == node.rect && shown.width >= MIN_SIDE && shown.height >= MIN_SIDE
            when (paint(shown, crossing, pixels)) {
                Paint.EDGES -> return null
                Paint.FLAT -> if (judged && node.content == Content.INK) blank = true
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
        val bordered = holders.filter { bordered(nodes[it].rect, pixels) }
        // One that fills the screen shows no border; the last such view listed is the likeliest.
        return bordered.minByOrNull { nodes[it].rect.area }
            ?: holders.maxWithOrNull(compareBy<Int> { nodes[it].rect.area }.thenBy { it })
    }

    private enum class Paint { EDGES, FLAT, UNJUDGED }

    private fun paint(area: Bounds, except: List<Bounds>, pixels: Pixels): Paint {
        if (area.isEmpty) return Paint.UNJUDGED
        var seen = 0
        for (y in area.top until area.bottom) {
            for (x in area.left until area.right) {
                if (except.any { it.near(x, y) }) continue
                seen++
                if (x + STEP < area.right && !except.any { it.near(x + STEP, y) } && pixels.differ(x, y, x + STEP, y)) return Paint.EDGES
                if (y + STEP < area.bottom && !except.any { it.near(x, y + STEP) } && pixels.differ(x, y, x, y + STEP)) return Paint.EDGES
            }
        }
        // Most of the text has to be free of other views before its absence means anything.
        return if (seen * 4 >= area.area * 3) Paint.FLAT else Paint.UNJUDGED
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

    private fun Bounds.near(x: Int, y: Int) =
        x >= left - STEP && x < right + STEP && y >= top - STEP && y < bottom + STEP

    private fun Bounds.within(other: Bounds) =
        Bounds(maxOf(left, other.left), maxOf(top, other.top), minOf(right, other.right), minOf(bottom, other.bottom)).collapsed()
}
