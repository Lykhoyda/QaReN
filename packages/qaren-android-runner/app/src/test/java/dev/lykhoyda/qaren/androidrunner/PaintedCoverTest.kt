/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import dev.lykhoyda.qaren.androidrunner.PaintedCover.Content
import dev.lykhoyda.qaren.androidrunner.PaintedCover.Node
import dev.lykhoyda.qaren.androidrunner.QaHierarchy.Bounds
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * QARE-967: a Tap on a control an in-app sheet covers is refused, naming the sheet; every other Tap goes on.
 * Frames are the ones an API 37 emulator reported for a React Native release app, its tab bar under a
 * campaign sheet, at a quarter of their size. Each test paints that screen the way the app does.
 */
class PaintedCoverTest {
    private val display = Bounds(0, 0, 270, 600)
    private val sheet = Bounds(0, 324, 270, 600)
    private val offer = Bounds(15, 516, 255, 560)
    private val tabBar = Bounds(0, 552, 270, 600)
    private val tab = Bounds(67, 552, 135, 584)
    private val label = Bounds(81, 573, 121, 583)

    private val nodes = listOf(
        Node(null, display, true, Content.NONE),
        Node(0, Bounds(0, 0, 270, 552), true, Content.NONE),
        Node(1, Bounds(10, 42, 260, 63), true, Content.INK),
        Node(0, sheet, true, Content.NONE),
        Node(0, Bounds(15, 340, 255, 361), true, Content.INK),
        Node(0, offer, true, Content.NONE),
        Node(0, tabBar, true, Content.NONE),
        Node(6, tabBar, true, Content.NONE),
        Node(6, tab, true, Content.NONE),
        Node(8, Bounds(93, 556, 109, 573), true, Content.INK),
        Node(8, label, true, Content.INK),
    )
    private val target = 8

    private class Canvas(val size: Bounds) {
        val argb = IntArray(size.right * size.bottom) { WHITE }

        fun fill(area: Bounds, color: Int) = apply {
            for (y in area.top until area.bottom) for (x in area.left until area.right) argb[y * size.right + x] = color
        }

        fun write(area: Bounds, color: Int = 0xFF222222.toInt()) = apply {
            for (x in area.left + 2 until area.right - 2 step 5) fill(Bounds(x, area.top + 2, x + 2, area.bottom - 2), color)
        }

        fun pixels() = PaintedCover.Pixels(size.right, size.bottom, argb)
    }

    private fun home() = Canvas(display).write(nodes[2].rect).fill(tabBar, 0xFFF8F8F8.toInt())
        .write(nodes[9].rect).write(label)

    private fun Canvas.openSheet() = fill(Bounds(0, 0, 270, 324), 0xFF909090.toInt()).fill(sheet, WHITE)
        .write(nodes[4].rect).fill(offer, 0xFFCBD5E1.toInt())

    @Test fun aSheetPaintedOverTheTabIsItsCover() =
        assertEquals(3, PaintedCover.coverOf(nodes, target, home().openSheet().pixels()))

    // The tree is the same whether the sheet is painted over the tab bar or lets it show through.
    @Test fun aTabThatStillShowsThroughTheLayersOverItIsNotCovered() =
        assertNull(PaintedCover.coverOf(nodes, target, home().write(nodes[4].rect).pixels()))

    @Test fun aPartOfTheTabThatStillShowsKeepsItUncovered() {
        val canvas = home().openSheet().write(label)
        assertNull(PaintedCover.coverOf(nodes, target, canvas.pixels()))
    }

    @Test fun aSheetWithoutTheTabInsideItIsNotItsCover() {
        val apart = nodes.filterIndexed { index, _ -> index != 3 && index != 7 }
            .map { it.copy(parent = null) }
            .mapIndexed { index, node -> if (index == 0) node.copy(rect = Bounds(0, 0, 270, 100)) else node }
            .map { if (it.rect == tabBar) it.copy(rect = Bounds(0, 552, 60, 600)) else it }
        assertNull(PaintedCover.coverOf(apart, apart.indexOfFirst { it.rect == tab }, home().openSheet().pixels()))
    }

    // A window marked secure captures as one black picture.
    @Test fun aBlackCaptureProvesNothing() =
        assertNull(PaintedCover.coverOf(nodes, target, Canvas(display).fill(display, 0xFF000000.toInt()).pixels()))

    @Test fun aSliverOfTextLeftByAViewportProvesNothing() {
        val clipped = nodes.map { if (it.content == Content.INK && it.parent == target) it.copy(whole = false) else it }
        assertNull(PaintedCover.coverOf(clipped, target, home().openSheet().pixels()))
    }

    @Test fun aControlWithoutTextOfItsOwnProvesNothing() {
        val image = nodes.map { if (it.parent == target) it.copy(content = Content.IMAGE) else it }
        assertNull(PaintedCover.coverOf(image, target, home().openSheet().pixels()))
    }

    @Test fun aScreenPaintedOverEverythingIsNamedByItsOwnNode() {
        val over = nodes + listOf(Node(0, display, true, Content.NONE), Node(0, Bounds(15, 100, 255, 121), true, Content.INK))
        val canvas = home().fill(display, WHITE).write(over.last().rect)
        assertEquals(11, PaintedCover.coverOf(over, target, canvas.pixels()))
    }

    @Test fun onlyTextAndDrawnIconsCountAsContentThatMustShow() {
        assertEquals(Content.INK, PaintedCover.contentOf("android.widget.TextView", "Notifications"))
        assertEquals(Content.INK, PaintedCover.contentOf("com.horcrux.svg.SvgView", null))
        assertEquals(Content.IMAGE, PaintedCover.contentOf("android.widget.ImageView", ""))
        assertEquals(Content.NONE, PaintedCover.contentOf("android.view.ViewGroup", " "))
    }

    private companion object {
        const val WHITE = -1
    }
}
