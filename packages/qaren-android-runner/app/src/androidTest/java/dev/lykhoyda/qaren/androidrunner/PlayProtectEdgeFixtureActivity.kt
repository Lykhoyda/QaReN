/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import java.io.File
import java.io.FileWriter

// App-side witness for the Play Protect edge tests. Every received touch-down, gesture, cancel, key-down,
// Back, click and text change appends one `<uptime-ms> <kind>` line to files/edge.log; a gesture's time is its down event's.
class PlayProtectEdgeFixtureActivity : Activity() {
    // The test APK's own process has no Kotlin stdlib: nothing here may call kotlin.jvm.internal
    // (no `==` on strings, no `!!`, no stdlib extensions, no non-null reference parameters).
    private var container: LinearLayout? = null
    private var field: EditText? = null
    private var downTime = 0L
    private var downX = 0f
    private var downY = 0f
    private var pointers = 0
    private var moved = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val column = LinearLayout(this)
        column.orientation = LinearLayout.VERTICAL
        // Below the status bar the window draws under, so no system window covers the pad.
        column.setPadding(0, resources.displayMetrics.heightPixels / 8, 0, 0)
        column.isFocusableInTouchMode = true
        val pad = View(this)
        pad.contentDescription = PAD
        column.addView(pad, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, resources.displayMetrics.heightPixels / 5))
        val input = newField(null)
        column.addView(input, row())
        val keys = ExactFillPrivacyFixtureActivity.SetTextRejectingEditText(this)
        keys.contentDescription = KEYS
        keys.showSoftInputOnFocus = false
        column.addView(keys, row())
        // Takes no focus from its tap and raises the stand-in prompt instead, so a Fill reaches only its focus tap.
        val late = ExactFillPrivacyFixtureActivity.SetTextRejectingEditText(this)
        late.contentDescription = LATE
        late.showSoftInputOnFocus = false
        late.isFocusable = false
        late.setOnTouchListener(object : View.OnTouchListener {
            override fun onTouch(v: View?, event: MotionEvent?): Boolean {
                if (event != null && event.actionMasked == MotionEvent.ACTION_UP) raisePrompt()
                return false
            }
        })
        column.addView(late, row())
        val button = Button(this)
        button.contentDescription = BUTTON
        button.setOnClickListener(object : View.OnClickListener {
            override fun onClick(v: View?) {
                append("click")
            }
        })
        column.addView(button, row())
        val ime = EditText(this)
        ime.contentDescription = IME
        column.addView(ime, row())
        container = column
        field = input
        watch(keys, "keys")
        watch(late, "late")
        watch(ime, "ime")
        setContentView(column)
        val focus = intent.getStringExtra(EXTRA_FOCUS)
        when {
            FIELD.equals(focus) -> input.requestFocus()
            IME.equals(focus) -> ime.requestFocus()
            else -> column.requestFocus()
        }
    }

    // Same identifier, class, text and position, but a new view: the old accessibility node goes stale.
    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        val column = container
        val old = field
        if (intent == null || !intent.getBooleanExtra(EXTRA_REMOUNT, false) || column == null || old == null) return
        val index = column.indexOfChild(old)
        val replacement = newField(old.text.toString())
        column.removeView(old)
        column.addView(replacement, index, row())
        field = replacement
        append("remount")
    }

    override fun dispatchTouchEvent(event: MotionEvent?): Boolean {
        if (event != null) {
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downTime = event.eventTime
                    downX = event.rawX
                    downY = event.rawY
                    pointers = 1
                    moved = false
                    write(downTime, "down")
                }
                MotionEvent.ACTION_POINTER_DOWN -> if (event.pointerCount > pointers) pointers = event.pointerCount
                MotionEvent.ACTION_MOVE -> {
                    val slop = ViewConfiguration.get(this).scaledTouchSlop
                    if (Math.hypot((event.rawX - downX).toDouble(), (event.rawY - downY).toDouble()) > slop) moved = true
                }
                MotionEvent.ACTION_CANCEL -> write(downTime, "cancel")
                MotionEvent.ACTION_UP -> {
                    val held = event.eventTime - downTime
                    val kind = if (pointers > 1) "pinch"
                        else if (moved) "scroll"
                        else if (held >= ViewConfiguration.getLongPressTimeout()) "long"
                        else "tap"
                    write(downTime, kind)
                }
            }
        }
        return super.dispatchTouchEvent(event)
    }

    override fun dispatchKeyEvent(event: KeyEvent?): Boolean {
        if (event != null && event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
            append(if (event.keyCode == KeyEvent.KEYCODE_BACK) "back-key" else "key")
        }
        return super.dispatchKeyEvent(event)
    }

    // Counted, never finishing, so one fixture instance witnesses every Back.
    @Suppress("OVERRIDE_DEPRECATION")
    override fun onBackPressed() {
        append("back")
    }

    private fun newField(text: String?): EditText {
        val input = EditText(this)
        input.contentDescription = FIELD
        input.showSoftInputOnFocus = false
        if (text != null) input.setText(text)
        watch(input, "field")
        return input
    }

    private fun watch(input: EditText, tag: String) {
        input.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(s: Editable?) {
                append("write $tag")
            }
        })
    }

    private fun raisePrompt() {
        val prompt = Intent()
        prompt.setClassName(PlayProtectPrompt.OWNER, PlayProtectDeclineInstrumentedTest.STAND_IN_ACTIVITY)
        prompt.putExtra("layout", "three")
        prompt.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            startActivity(prompt)
        } catch (_: RuntimeException) {
            append("prompt-unavailable")
        }
    }

    private fun row() = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)

    private fun append(kind: String) = write(android.os.SystemClock.uptimeMillis(), kind)

    private fun write(time: Long, kind: String) {
        val writer = FileWriter(File(filesDir, LOG), true)
        try {
            writer.write("$time $kind\n")
        } finally {
            writer.close()
        }
    }

    companion object {
        const val LOG = "edge.log"
        const val EXTRA_FOCUS = "focus"
        const val EXTRA_REMOUNT = "remount"
        const val PAD = "qa-pp-pad"
        const val FIELD = "qa-pp-field"
        const val KEYS = "qa-pp-keys"
        const val LATE = "qa-pp-late"
        const val BUTTON = "qa-pp-button"
        const val IME = "qa-pp-ime"
    }
}
