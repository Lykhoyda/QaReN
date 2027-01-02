/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import android.app.Activity
import android.app.AlertDialog
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

// A nested layout whose second button and second input sit under clickable covers drawn above them,
// and a one-row scroll view whose second button is scrolled out of view.
class QaHierarchyFixtureActivity : Activity() {
    private var counter: TextView? = null
    private var count = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (intent.hasExtra(COUNTER_VISIT)) {
            launchCounterFixture()
            return
        }
        if (intent.hasExtra(PAINT_ORDER)) {
            launchPaintOrderFixture()
            return
        }
        if (intent.hasExtra(OWN_TEXT)) {
            launchOwnTextFixture()
            return
        }
        val clear = Button(this).apply { contentDescription = CLEAR_IDENTIFIER }
        clear.setOnLongClickListener {
            AlertDialog.Builder(this)
                .setTitle(NATIVE_ALERT_TITLE)
                .setMessage("Native hierarchy fixture")
                .setNegativeButton(NATIVE_ALERT_DECLINE, null)
                .setPositiveButton("Discard", null)
                .show()
            true
        }
        val covered = Button(this).apply { contentDescription = COVERED_IDENTIFIER }
        val openInput = EditText(this).apply {
            contentDescription = OPEN_INPUT_IDENTIFIER
            showSoftInputOnFocus = false
        }
        val coveredInput = EditText(this).apply {
            contentDescription = COVERED_INPUT_IDENTIFIER
            showSoftInputOnFocus = false
        }
        coveredInput.setText(COVERED_INPUT_TEXT)
        // The one input that opens the soft keyboard when it takes focus.
        val keyboardInput = EditText(this).apply { contentDescription = KEYBOARD_INPUT_IDENTIFIER }
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(clear, LinearLayout.LayoutParams(ROW_WIDTH, ROW_HEIGHT))
            addView(covered, LinearLayout.LayoutParams(ROW_WIDTH, ROW_HEIGHT))
            addView(openInput, LinearLayout.LayoutParams(ROW_WIDTH, ROW_HEIGHT))
            addView(coveredInput, LinearLayout.LayoutParams(ROW_WIDTH, ROW_HEIGHT))
            addView(keyboardInput, LinearLayout.LayoutParams(ROW_WIDTH, ROW_HEIGHT))
        }
        val cover = clickableCover(COVER_IDENTIFIER)
        val inputCover = clickableCover(INPUT_COVER_IDENTIFIER)
        // The test APK's own process has no Kotlin stdlib, so no lambda returns Unit here.
        // Rows start below the status bar: an edge-to-edge window draws under it, and a
        // system window over the point is itself an occluder.
        val columnParams = FrameLayout.LayoutParams(ROW_WIDTH, ROW_HEIGHT * 5, Gravity.TOP)
        columnParams.topMargin = TOP_OFFSET
        val coverParams = FrameLayout.LayoutParams(ROW_WIDTH, ROW_HEIGHT, Gravity.TOP)
        coverParams.topMargin = TOP_OFFSET + ROW_HEIGHT
        val inputCoverParams = FrameLayout.LayoutParams(ROW_WIDTH, ROW_HEIGHT, Gravity.TOP)
        inputCoverParams.topMargin = TOP_OFFSET + ROW_HEIGHT * 3
        val scroll = ScrollView(this)
        scroll.addView(
            LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                addView(Button(this@QaHierarchyFixtureActivity), LinearLayout.LayoutParams(ROW_WIDTH, ROW_HEIGHT))
                addView(
                    Button(this@QaHierarchyFixtureActivity).apply { contentDescription = SCROLLED_OUT_IDENTIFIER },
                    LinearLayout.LayoutParams(ROW_WIDTH, ROW_HEIGHT),
                )
            },
        )
        val scrollParams = FrameLayout.LayoutParams(ROW_WIDTH, ROW_HEIGHT, Gravity.TOP)
        scrollParams.topMargin = TOP_OFFSET + ROW_HEIGHT * 5 + ROW_HEIGHT / 4
        val root = FrameLayout(this)
        root.addView(column, columnParams)
        root.addView(scroll, scrollParams)
        root.addView(cover, coverParams)
        root.addView(inputCover, inputCoverParams)
        // Neither input starts focused, so every fill needs its focus tap.
        root.isFocusableInTouchMode = true
        setContentView(root)
        root.requestFocus()
    }

    // Raised tabs: a plain sheet is painted over the first and over a picture under that tab, a sheet with
    // its own button over the second, and a see-through layer lies over the third. An input under them has a
    // plain sheet of its own.
    private fun launchPaintOrderFixture() {
        val root = ChildOrderLayout(this)
        root.setBackgroundColor(WHITE)
        val picture = ImageView(this)
        picture.contentDescription = SHEET_PICTURE_IDENTIFIER
        picture.isClickable = true
        picture.setBackgroundColor(PICTURE_COLOR)
        val pictureParams = rowParams(0, 1)
        pictureParams.height = ROW_HEIGHT / 2
        root.addView(picture, pictureParams)
        root.addView(raisedTab(SHEET_TAB_IDENTIFIER, "Under the sheet"), rowParams(0, 1))
        root.addView(barTab(), rowParams(2, 1))
        root.addView(raisedTab(LAYER_TAB_IDENTIFIER, "Under the layer"), rowParams(3, 1))
        root.addView(sheetInput(), rowParams(4, 1))
        val sheet = View(this)
        sheet.contentDescription = PLAIN_SHEET_IDENTIFIER
        sheet.setBackgroundColor(SHEET_COLOR)
        val title = TextView(this)
        title.setText("Spring campaign")
        val buttonSheet = View(this)
        buttonSheet.setBackgroundColor(SHEET_COLOR)
        root.addView(buttonSheet, rowParams(2, 1))
        val sheetButton = Button(this)
        sheetButton.contentDescription = SHEET_BUTTON_IDENTIFIER
        sheetButton.setText("See the offer")
        sheetButton.stateListAnimator = null
        val buttonParams = FrameLayout.LayoutParams(ROW_WIDTH, ROW_HEIGHT / 2, Gravity.TOP)
        buttonParams.topMargin = TOP_OFFSET + ROW_HEIGHT * 2 + ROW_HEIGHT / 2
        root.addView(sheetButton, buttonParams)
        val layer = View(this)
        layer.contentDescription = LAYER_IDENTIFIER
        root.addView(sheet, rowParams(0, 2))
        root.addView(title, rowParams(1, 1))
        root.addView(layer, rowParams(3, 1))
        val inputSheet = View(this)
        inputSheet.setBackgroundColor(SHEET_COLOR)
        root.addView(inputSheet, rowParams(4, 1))
        // The input never starts focused, so every fill needs its focus tap.
        root.isFocusableInTouchMode = true
        if (intent.hasExtra(SECURE)) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        setContentView(root)
        root.requestFocus()
        if (intent.hasExtra(FULL_SCREEN) && Build.VERSION.SDK_INT >= 30) {
            window.insetsController?.hide(WindowInsets.Type.statusBars())
        }
    }

    // Views that all report the class android.view.View: words a person reads, a name only a screen reader says, a
    // read-only text field, once with a value and once with its placeholder, and a text field the app turned off.
    // Android reports that last one as editable and the read-only ones not: an EditText always holds editable text, and
    // setRawInputType gives a TextView the input type of a field without making its text editable.
    private fun launchOwnTextFixture() {
        val words = TextView(this)
        words.setText(OWN_TEXT_WORDS)
        val named = View(this)
        named.contentDescription = OWN_TEXT_NAME
        val filled = TextView(this)
        filled.setText(OWN_TEXT_VALUE)
        filled.setRawInputType(InputType.TYPE_CLASS_TEXT)
        val empty = TextView(this)
        empty.hint = OWN_TEXT_HINT
        empty.setRawInputType(InputType.TYPE_CLASS_TEXT)
        val turnedOff = EditText(this)
        turnedOff.setText(OWN_TEXT_TURNED_OFF)
        turnedOff.isEnabled = false
        val column = LinearLayout(this)
        column.orientation = LinearLayout.VERTICAL
        for (view in arrayOf(words, named, filled, empty, turnedOff)) {
            view.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
            view.accessibilityDelegate = PlainViewRole()
            column.addView(view, LinearLayout.LayoutParams(ROW_WIDTH, ROW_HEIGHT))
        }
        val root = FrameLayout(this)
        root.addView(column, rowParams(0, 5))
        setContentView(root)
    }

    private fun sheetInput(): EditText {
        val input = EditText(this)
        input.contentDescription = SHEET_INPUT_IDENTIFIER
        input.showSoftInputOnFocus = false
        if (intent.hasExtra(PASSWORD)) {
            input.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        }
        input.setText(COVERED_INPUT_TEXT)
        return input
    }

    private fun raisedTab(identifier: String, label: String): Button {
        val tab = Button(this)
        tab.contentDescription = identifier
        tab.setText(label)
        tab.stateListAnimator = null
        tab.elevation = 24f
        return tab
    }

    // Its label sits in the top half, clear of the sheet's button.
    private fun barTab(): FrameLayout {
        val tab = FrameLayout(this)
        tab.isClickable = true
        tab.elevation = 24f
        val label = TextView(this)
        label.setText("Under the button")
        tab.addView(label, FrameLayout.LayoutParams(ROW_WIDTH, ROW_HEIGHT / 3, Gravity.TOP))
        return tab
    }

    private fun rowParams(row: Int, rows: Int): FrameLayout.LayoutParams {
        val params = FrameLayout.LayoutParams(ROW_WIDTH, ROW_HEIGHT * rows, Gravity.TOP)
        params.topMargin = TOP_OFFSET + ROW_HEIGHT * row
        return params
    }

    @Suppress("DEPRECATION")
    private fun launchCounterFixture() {
        val visit = intent.getStringExtra(COUNTER_VISIT)
        val replies = intent.getParcelableExtra<Messenger>(COUNTER_REPLIES) ?: return
        val counterId = resources.getIdentifier(COUNTER_ID, "id", packageName)
        val siblingId = resources.getIdentifier(COUNTER_SIBLING_ID, "id", packageName)
        val rowId = resources.getIdentifier(COUNTER_ROW_ID, "id", packageName)
        if (counterId == 0 || siblingId == 0 || rowId == 0) throw IllegalStateException("Counter fixture IDs are missing")
        val original = counterView(counterId, COUNTER_ZERO)
        val sibling = counterView(siblingId, COUNTER_SIBLING)
        counter = original
        original.setOnClickListener {
            count += 1
            original.setText(COUNTER_ONE)
        }
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(original, LinearLayout.LayoutParams(ROW_WIDTH, COUNTER_ROW_HEIGHT))
            addView(sibling, LinearLayout.LayoutParams(ROW_WIDTH, COUNTER_ROW_HEIGHT))
        }
        val root = FrameLayout(this)
        val params = FrameLayout.LayoutParams(ROW_WIDTH, COUNTER_ROW_HEIGHT * 2, Gravity.TOP)
        params.topMargin = TOP_OFFSET / 2
        root.addView(column, params)
        setContentView(root)
        val controller = Messenger(Handler(Looper.getMainLooper()) { msg: Message? ->
            val requestVisit = msg?.data?.getString(COUNTER_VISIT) ?: return@Handler false
            if (!requestVisit.equals(visit)) return@Handler false
            val current = counter ?: return@Handler false
            val bound = when (msg.what) {
                COUNTER_COMMIT -> {
                    current.performClick()
                    val displayed = original.text
                    current === original && original.isAttachedToWindow && original.parent === column &&
                        displayed != null && COUNTER_ONE.equals(displayed.toString())
                }
                COUNTER_REPLACE -> {
                    column.removeView(current)
                    val twin = counterView(counterId, if (count == 0) COUNTER_ZERO else COUNTER_ONE)
                    twin.isClickable = true
                    column.addView(twin, 0, LinearLayout.LayoutParams(ROW_WIDTH, COUNTER_ROW_HEIGHT))
                    counter = twin
                    !original.isAttachedToWindow && twin.parent === column
                }
                COUNTER_TOGGLE_ROW_ID -> {
                    // View.setId sends no accessibility event, as when React Native changes a testID.
                    column.id = if (column.id == rowId) View.NO_ID else rowId
                    true
                }
                COUNTER_MOVE_ROWS -> {
                    // View.setTop and setBottom send no accessibility event.
                    column.bottom = column.bottom + COUNTER_ROW_HEIGHT * 3
                    column.top = column.top + COUNTER_ROW_HEIGHT * 3
                    true
                }
                COUNTER_CLOSE -> {
                    finish()
                    isFinishing
                }
                else -> return@Handler false
            }
            val reply = Message.obtain(null, msg.what, count, if (bound) 1 else 0)
            reply.data.putString(COUNTER_VISIT, visit)
            replies.send(reply)
            true
        })
        val ready = Message.obtain(null, COUNTER_READY)
        ready.replyTo = controller
        ready.data.putString(COUNTER_VISIT, visit)
        replies.send(ready)
    }

    private fun counterView(resourceId: Int, label: String?): TextView {
        val view = TextView(this)
        view.id = resourceId
        view.setText(label)
        view.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
        return view
    }

    private fun clickableCover(identifier: String): View {
        val cover = View(this)
        cover.contentDescription = identifier
        cover.isClickable = true
        cover.setBackgroundColor(0xFF336699.toInt())
        return cover
    }

    companion object {
        const val NATIVE_ALERT_TITLE = "Discard changes?"
        const val NATIVE_ALERT_DECLINE = "Keep editing"
        const val CLEAR_IDENTIFIER = "qa-clear"
        const val COVERED_IDENTIFIER = "qa-covered"
        const val COVER_IDENTIFIER = "qa-cover"
        const val OPEN_INPUT_IDENTIFIER = "qa-open-input"
        const val COVERED_INPUT_IDENTIFIER = "qa-covered-input"
        const val INPUT_COVER_IDENTIFIER = "qa-input-cover"
        const val KEYBOARD_INPUT_IDENTIFIER = "qa-keyboard-input"
        const val SCROLLED_OUT_IDENTIFIER = "qa-scrolled-out"
        const val COVERED_INPUT_TEXT = "before"
        const val PAINT_ORDER = "paint-order"
        const val PASSWORD = "password"
        const val SECURE = "secure"
        const val FULL_SCREEN = "full-screen"
        const val OWN_TEXT = "own-text"
        const val OWN_TEXT_WORDS = "Read the terms"
        const val OWN_TEXT_NAME = "Open the terms"
        const val OWN_TEXT_VALUE = "Locked value"
        const val OWN_TEXT_HINT = "Locked placeholder"
        const val OWN_TEXT_TURNED_OFF = "Turned-off value"
        const val SHEET_TAB_IDENTIFIER = "qa-sheet-tab"
        const val SHEET_PICTURE_IDENTIFIER = "qa-sheet-picture"
        const val LAYER_TAB_IDENTIFIER = "qa-layer-tab"
        const val SHEET_BUTTON_IDENTIFIER = "qa-sheet-button"
        const val SHEET_INPUT_IDENTIFIER = "qa-sheet-input"
        const val PLAIN_SHEET_IDENTIFIER = "qa-plain-sheet"
        const val LAYER_IDENTIFIER = "qa-layer"
        const val WHITE = -1
        const val SHEET_COLOR = 0xFFE2E8F0.toInt()
        const val PICTURE_COLOR = 0xFF336699.toInt()
        const val COUNTER_VISIT = "counter-visit"
        const val COUNTER_REPLIES = "counter-replies"
        const val COUNTER_READY = 1
        const val COUNTER_COMMIT = 2
        const val COUNTER_REPLACE = 3
        const val COUNTER_CLOSE = 4
        const val COUNTER_TOGGLE_ROW_ID = 5
        const val COUNTER_MOVE_ROWS = 6
        const val COUNTER_ID = "qa_counter"
        const val COUNTER_SIBLING_ID = "qa_counter_sibling"
        const val COUNTER_ROW_ID = "qa_counter_row"
        const val COUNTER_ZERO = "Button presses 0"
        const val COUNTER_ONE = "Button presses 1"
        const val COUNTER_SIBLING = "Submits 0"
        const val COUNTER_ROW_HEIGHT = 96
        const val ROW_WIDTH = 600
        const val ROW_HEIGHT = 240
        const val TOP_OFFSET = 480
    }
}
