/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import dev.lykhoyda.qaren.androidrunner.PaintedCover.Content
import dev.lykhoyda.qaren.androidrunner.PaintedCover.Missed
import dev.lykhoyda.qaren.androidrunner.PaintedCover.Node
import dev.lykhoyda.qaren.androidrunner.QaHierarchy.Bounds
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Which words of a list the screen shows under a view the read cannot place: a cover Android lists before the
 * list has to fail the rows it hides, and a see-through view must not. A wrong answer either way changes a
 * verdict, so every doubt gives none, and a run that must keep its screen private gets no picture at all.
 * Frames are the ones an emulator reported for a release build with a full-screen view over a full-screen
 * list, at a quarter of their size.
 */
class PaintedWordsTest {
    private val display = Bounds(0, 0, 270, 584)

    // The emulator's 2.75, at a quarter too: the last 48 dp start at row 551 of the pixels, the last 32 dp at 562.
    private val density = 0.6875f
    private val statusBar = Bounds(0, 0, 270, 35)
    private val words = (0 until 8).map { Bounds(16, 64 + 66 * it, 253, 79 + 66 * it) }

    // The window, the full-screen view over the list, the list, and its rows' words.
    private val nodes = listOf(
        Node(null, display, true, Content.NONE),
        Node(0, display, true, Content.NONE),
        Node(0, display, true, Content.NONE),
    ) + words.map { Node(2, it, true, Content.INK) }
    private val rows = words.indices.map { it + 3 }

    private class Canvas(val size: Bounds) {
        val argb = IntArray(size.right * size.bottom) { ROW }

        fun fill(area: Bounds, color: Int) = apply {
            for (y in area.top until area.bottom) for (x in area.left until area.right) argb[y * size.right + x] = color
        }

        fun write(area: Bounds, color: Int = 0xFF0F172A.toInt()) = apply {
            for (x in area.left + 2 until area.left + 40 step 5) fill(Bounds(x, area.top + 2, x + 2, area.bottom - 2), color)
        }

        fun pixels() = PaintedCover.Pixels(size.right, size.bottom, argb)
    }

    private fun list() = words.fold(Canvas(display)) { canvas, row -> canvas.write(row) }
    private fun covered(color: Int = SLATE) = list().fill(display, color)

    private var pictures = 0

    private fun judged(
        on: List<Node>,
        screen: Canvas?,
        inFront: (Int) -> List<Bounds> = { emptyList() },
        asked: Boolean = true,
        bar: () -> Int? = { statusBar.bottom },
        after: (Int) -> Bounds? = { on[it].rect },
    ): PaintedCover.Words = PaintedCover.wordsShown(on, display, density, asked, inFront, bar, after) {
        pictures++
        screen?.pixels()
    }

    private fun shown(
        on: List<Node>,
        screen: Canvas,
        inFront: List<Bounds> = emptyList(),
        asked: Boolean = true,
        bar: () -> Int? = { statusBar.bottom },
        after: (Int) -> Bounds? = { on[it].rect },
    ): Map<Int, Boolean> = judged(on, screen, { inFront }, asked, bar, after).also { assertEquals(null, it.missed) }.painted

    private fun changed(index: Int, change: Node.() -> Node) = nodes.toMutableList().also { it[index] = it[index].change() }
    private fun all(answer: Boolean) = rows.associateWith { answer }

    @Test fun aFlatCoverOfAnotherColourNeedsNoControl() {
        assertEquals(all(false), shown(nodes, covered()))
        assertEquals(1, pictures)
    }

    @Test fun wordsThatShowThroughTheViewAreShown() = assertEquals(all(true), shown(nodes, list()))

    @Test fun onlyTheRowsUnderAPartialCoverAreMissing() {
        val upper = Bounds(0, 0, 270, 255)
        assertEquals(rows.associateWith { it - 3 >= 3 }, shown(changed(1) { copy(rect = upper) }, list().fill(upper, SLATE)))
    }

    // Accessibility reports the label as the row's words, but nothing paints it.
    @Test fun anAccessibilityLabelIsNotAWord() {
        val label = PaintedCover.contentOf("android.view.ViewGroup", "")
        assertEquals(all(true) - 5, shown(changed(5) { copy(content = label) }, list().fill(words[2], ROW)))
    }

    // The clock is painted over the cover, in the frame of a row behind the status bar.
    @Test fun aClockOverACoveredRowDoesNotShowThatRow() {
        val behind = words[0].copy(top = 14, bottom = 29)
        val screen = covered().write(behind, WHITE)
        assertEquals(all(false) - 3, shown(changed(3) { copy(rect = behind) }, screen, inFront = listOf(statusBar)))
    }

    // Android lists no window for the bar while System UI stands still, and shows the clock all the same.
    @Test fun aCoveredRowUnderTheClockHasNoAnswerWhenTheStatusBarHasNoWindow() {
        val behind = words[0].copy(top = 14, bottom = 29)
        val screen = covered().write(behind, WHITE)
        assertEquals(all(false) - 3, shown(changed(3) { copy(rect = behind) }, screen))
        val touching = words[0].copy(top = statusBar.bottom - 1, bottom = statusBar.bottom + 14)
        assertEquals(all(false) - 3, shown(changed(3) { copy(rect = touching) }, covered()))
        val below = touching.copy(top = statusBar.bottom, bottom = statusBar.bottom + 15)
        assertEquals(all(false), shown(changed(3) { copy(rect = below) }, covered()))
    }

    // The bar comes or goes while the picture is taken.
    @Test fun theLargerOfTheTwoPlacesCounts() {
        val behind = words[0].copy(top = 14, bottom = 29)
        val on = changed(3) { copy(rect = behind) }
        for (places in listOf(listOf(0, 35), listOf(35, 0))) {
            val next = places.iterator()
            assertEquals(all(false) - 3, shown(on, covered().write(behind, WHITE), bar = { next.next() }))
        }
        // An app that hides the bar has words up there like anywhere else.
        assertEquals(all(false), shown(on, covered(), bar = { 0 }))
    }

    @Test fun aPlaceThatCannotBeReadGivesNoWordAnAnswerAndTakesNoPicture() {
        val unknown = PaintedCover.Words(emptyMap(), Missed.BAR_PLACE_UNKNOWN)
        assertEquals(unknown, judged(nodes, covered(), bar = { null }))
        assertEquals(0, pictures)
        val places = listOf(35, null).iterator()
        assertEquals(unknown, judged(nodes, covered(), bar = { places.next() }))
    }

    @Test fun aRowUnderTheOpenKeyboardIsNotJudged() {
        val keyboard = Bounds(0, 380, 270, 568)
        val under = rows.filter { words[it - 3].bottom > keyboard.top }
        assertEquals(3, under.size)
        assertEquals(all(true) - under.toSet(), shown(nodes, list().fill(keyboard, SLATE), inFront = listOf(keyboard)))
    }

    // Three buttons in landscape: the bar stands at the side, and a word that reaches under it is in doubt.
    @Test fun aRowThatReachesUnderABarAtTheSideIsNotJudged() {
        val bar = Bounds(237, 0, 270, 584)
        val short = words[2].copy(right = 237)
        assertEquals(mapOf(5 to true), shown(changed(5) { copy(rect = short) }, list().fill(bar, SLATE), inFront = listOf(bar)))
    }

    // Android lists no window for the navigation handle, and paints it over the app 10 dp above the bottom edge.
    @Test fun theNavigationHandleOverACoveredRowDoesNotShowThatRow() {
        val last = words[7].copy(top = 562, bottom = 577)
        val handle = Bounds(97, 575, 172, 578)
        val screen = covered().fill(handle, WHITE)
        assertEquals(all(false) - 10, shown(changed(10) { copy(rect = last) }, screen))
        assertEquals(all(true) - 10, shown(changed(10) { copy(rect = last) }, list().write(last).fill(handle, WHITE)))
    }

    @Test fun aWordThatTouchesTheLast48DpIsNeverMissing() {
        val above = words[7].copy(top = 536, bottom = 551)
        assertEquals(all(false), shown(changed(10) { copy(rect = above) }, covered()))
        val touching = above.copy(bottom = 552)
        assertEquals(all(false) - 10, shown(changed(10) { copy(rect = touching) }, covered()))
    }

    @Test fun aWordIsShownByItsPartAboveTheLast32Dp() {
        val last = words[7].copy(top = 552, bottom = 567)
        val empty = list().fill(words[7], ROW)
        assertEquals(all(true), shown(changed(10) { copy(rect = last) }, empty.write(last)))
        val below = list().fill(words[7], ROW).write(last.copy(top = 560, bottom = 569))
        assertEquals(all(true) - 10, shown(changed(10) { copy(rect = last) }, below))
        // Seven rows of pixels are left above the line, one too few to tell writing from a line.
        val low = words[7].copy(top = 555, bottom = 570)
        assertEquals(all(true) - 10, shown(changed(10) { copy(rect = low) }, list().fill(words[7], ROW).write(low)))
    }

    // The buttons are drawn above the last 32 dp too, so their edges would pass for the row's own.
    @Test fun aButtonBarOverACoveredRowDoesNotShowThatRow() {
        val last = words[7].copy(top = 552, bottom = 567)
        val bar = Bounds(0, 551, 270, 584)
        val screen = covered().write(last, WHITE)
        assertEquals(all(false) - 10, shown(changed(10) { copy(rect = last) }, screen, inFront = listOf(bar)))
    }

    // A drawer over half of the list hides short words whose frames reach beyond it. No single view holds such a
    // word but the page background, which would answer for the drawer.
    @Test fun aWordCutByTheEdgeOfAViewHasNoAnswer() {
        val drawer = Bounds(0, 0, 135, 584)
        val on = changed(1) { copy(rect = drawer) }
        assertEquals(emptyMap<Int, Boolean>(), shown(on, list().fill(drawer, SLATE)))
        assertEquals("words that show", emptyMap<Int, Boolean>(), shown(on, list()))
    }

    // Either could have painted what is there, so neither has an answer.
    @Test fun theCoversOwnWordsSayNothingAboutTheRowTheyCross() {
        val loading = Bounds(108, 194, 162, 212)
        val on = nodes + Node(1, loading, true, Content.INK)
        assertEquals(all(false) - 5, shown(on, covered().write(loading, WHITE)))
    }

    // A video or a map paints edges of its own over the whole list.
    @Test fun aViewThatDrawsItselfNeverShowsTheRowsBehindIt() =
        assertEquals(emptyMap<Int, Boolean>(), shown(nodes + Node(0, display, true, Content.IMAGE), list()))

    // A window marked secure captures as black, so black alone proves nothing.
    @Test fun aBlackAreaNeedsAPaintedWordOfTheSameWindow() {
        assertEquals(emptyMap<Int, Boolean>(), shown(nodes, covered(BLACK)))
        val upper = Bounds(0, 0, 270, 255)
        assertEquals(rows.associateWith { it - 3 >= 3 }, shown(changed(1) { copy(rect = upper) }, list().fill(upper, BLACK)))
    }

    // A black theme is not quite black, or shows its border: a secure window has no pixel of its own.
    @Test fun onlyAnAreaOfPureBlackNeedsThatControl() {
        assertEquals(all(false), shown(nodes, covered(0xFF010101.toInt())))
        val speck = covered(BLACK)
        for (row in words) speck.fill(Bounds(row.left + 9, row.top + 5, row.left + 10, row.top + 6), 0xFF010101.toInt())
        assertEquals(all(false), shown(nodes, speck))
    }

    @Test fun aWordOfAnotherWindowIsNoControl() {
        val dialog = Bounds(35, 270, 235, 330)
        val question = Bounds(45, 280, 225, 295)
        val on = nodes + Node(null, dialog, true, Content.NONE) + Node(nodes.size, question, true, Content.INK)
        val screen = covered(BLACK).fill(dialog, WHITE).write(question)
        val inFront = { word: Int -> if (word < nodes.size) listOf(dialog) else emptyList() }
        assertEquals(mapOf(on.lastIndex to true), judged(on, screen, inFront).painted)
    }

    @Test fun aRowTheListCutsOffIsNotJudged() =
        assertEquals(all(false) - 10, shown(changed(10) { copy(whole = false) }, covered()))

    // The list still moves: the frame read before the picture is empty in it.
    @Test fun aMissingWordThatMovedIsNotJudged() {
        val moved = words[2].copy(top = words[2].top - 40, bottom = words[2].bottom - 40)
        val screen = list().fill(words[2], ROW)
        val seen = judged(nodes, screen, after = { if (it == 5) moved else nodes[it].rect })
        assertEquals(PaintedCover.Words(all(true) - 5, Missed.MOVED), seen)
    }

    // Neither is an answer about the view, so the step may look again.
    @Test fun aPictureThatFailedOrWordsThatMovedAreNamed() {
        val failed = PaintedCover.Words(emptyMap(), Missed.PICTURE_FAILED)
        assertEquals(failed, judged(nodes, null))
        val turned = Canvas(Bounds(0, 0, display.bottom, display.right))
        assertEquals("a picture of the screen in another rotation", failed, judged(nodes, turned))
        val moved = judged(nodes, covered(), after = { null })
        assertEquals(PaintedCover.Words(emptyMap(), Missed.MOVED), moved)
    }

    @Test fun noPictureWithAPasswordFieldInTheTreeOrWithoutBeingAsked() {
        val field = Node(0, Bounds(16, 20, 253, 45), true, Content.NONE, password = true)
        assertEquals(emptyMap<Int, Boolean>(), shown(nodes + field, covered()))
        assertEquals(emptyMap<Int, Boolean>(), shown(nodes, covered(), asked = false))
        assertEquals(0, pictures)
    }

    private companion object {
        const val WHITE = -1
        const val BLACK = 0xFF000000.toInt()
        const val SLATE = 0xFF334155.toInt()
        const val ROW = 0xFFE0F2FE.toInt()
    }
}
