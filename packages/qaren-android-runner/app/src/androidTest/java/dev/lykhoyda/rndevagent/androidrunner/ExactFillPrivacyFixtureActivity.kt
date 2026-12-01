package dev.lykhoyda.rndevagent.androidrunner

import android.app.Activity
import android.content.Context
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

class ExactFillPrivacyFixtureActivity : Activity() {
    private var accessibilitySends = 0
    private var keyeventSends = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // The test APK's own process has no Kotlin stdlib: nothing here may
        // call kotlin.jvm.internal (no `==` on strings, no non-null parameters).
        if (LAYOUT_SCROLL.equals(intent.getStringExtra(EXTRA_LAYOUT))) {
            setContentView(scrollLayout())
            return
        }
        val layout = intent.getStringExtra(EXTRA_LAYOUT)
        if (LAYOUT_COUNTED_OTP.equals(layout) || LAYOUT_COUNTED_OTP_CHANGED.equals(layout)) {
            setContentView(countedOtpLayout(LAYOUT_COUNTED_OTP_CHANGED.equals(layout)))
            return
        }
        val privacyInput = EditText(this).apply {
            contentDescription = FIELD_IDENTIFIER
            hint = "Placeholder"
            showSoftInputOnFocus = false
        }
        val placeholderClearInput = EditText(this).apply {
            contentDescription = PLACEHOLDER_CLEAR_IDENTIFIER
            hint = "Placeholder"
            setText("existing")
            showSoftInputOnFocus = false
        }
        val plainClearInput = EditText(this).apply {
            contentDescription = PLAIN_CLEAR_IDENTIFIER
            setText("existing")
            showSoftInputOnFocus = false
        }
        val keyEventInput = SetTextRejectingEditText(this).apply {
            contentDescription = KEY_EVENT_IDENTIFIER
            setText("existing")
            showSoftInputOnFocus = false
        }
        val inputLayout = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
        )
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            addView(privacyInput, inputLayout)
            addView(placeholderClearInput, inputLayout)
            addView(plainClearInput, inputLayout)
            addView(keyEventInput, inputLayout)
        }
        setContentView(container)
        privacyInput.requestFocus()
    }

    private fun countedOtpLayout(changed: Boolean): View {
        val status = TextView(this)
        status.text = "Ready"
        status.contentDescription = COUNTED_STATUS_READY
        val accessibilityCount = TextView(this)
        val keyeventCount = TextView(this)
        accessibilityCount.visibility = View.GONE
        keyeventCount.visibility = View.GONE
        val inspect = Button(this)
        inspect.text = "Read delivery count"
        inspect.contentDescription = COUNTED_INSPECT
        inspect.setOnClickListener {
            accessibilityCount.visibility = View.VISIBLE
            keyeventCount.visibility = View.VISIBLE
        }
        fun showCounts() {
            accessibilityCount.text = "Accessibility sends: " + accessibilitySends
            accessibilityCount.contentDescription = "rn-fill-accessibility-sends:" + accessibilitySends
            keyeventCount.text = "Keyevent sends: " + keyeventSends
            keyeventCount.contentDescription = "rn-fill-keyevent-sends:" + keyeventSends
        }
        val input = object : EditText(this) {
            override fun performAccessibilityAction(action: Int, arguments: Bundle?): Boolean {
                if (action != AccessibilityNodeInfo.ACTION_SET_TEXT)
                    return super.performAccessibilityAction(action, arguments)
                val offered = arguments?.getCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE)
                if (isFullCode(offered)) {
                    accessibilitySends++
                    if (changed) {
                        status.text = "Code accepted"
                        status.contentDescription = COUNTED_STATUS_ACCEPTED
                    }
                    showCounts()
                }
                return true
            }
        }
        input.contentDescription = COUNTED_OTP_IDENTIFIER
        input.setText("prior")
        input.showSoftInputOnFocus = false
        input.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(text: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(text: CharSequence?, start: Int, before: Int, count: Int) {
                if (isFullCode(text)) {
                    keyeventSends++
                    showCounts()
                }
            }
            override fun afterTextChanged(text: Editable?) {}
        })
        showCounts()
        val container = LinearLayout(this)
        container.orientation = LinearLayout.VERTICAL
        container.addView(status)
        container.addView(inspect)
        container.addView(input)
        container.addView(accessibilityCount)
        container.addView(keyeventCount)
        input.requestFocus()
        return container
    }

    private fun isFullCode(text: CharSequence?): Boolean {
        if (text == null || text.length != 6) return false
        for (index in 0 until text.length) {
            if (text[index] < '0' || text[index] > '9') return false
        }
        return true
    }

    // A field at the top of a tall scroll view, so a test can fill it and then
    // scroll it out of view before a snapshot.
    private fun scrollLayout(): View {
        val offscreenInput = EditText(this).apply {
            contentDescription = OFFSCREEN_IDENTIFIER
            showSoftInputOnFocus = false
        }
        val spacer = View(this).apply { contentDescription = SCROLL_SPACER_IDENTIFIER }
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            // Below the status bar the window draws under, so the field starts on screen.
            setPadding(0, resources.displayMetrics.heightPixels / 4, 0, 0)
            addView(
                offscreenInput,
                LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ),
            )
            addView(
                spacer,
                LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    resources.displayMetrics.heightPixels * 3,
                ),
            )
        }
        return ScrollView(this).apply {
            contentDescription = SCROLL_IDENTIFIER
            addView(content)
        }
    }

    // Ignores ACTION_SET_TEXT so the runner descends to its key-event tier.
    class SetTextRejectingEditText(context: Context?) : EditText(context) {
        override fun performAccessibilityAction(action: Int, arguments: Bundle?): Boolean =
            if (action == AccessibilityNodeInfo.ACTION_SET_TEXT) {
                false
            } else {
                super.performAccessibilityAction(action, arguments)
            }
    }

    companion object {
        const val EXTRA_LAYOUT = "layout"
        const val LAYOUT_SCROLL = "scroll"
        const val LAYOUT_COUNTED_OTP = "counted-otp"
        const val LAYOUT_COUNTED_OTP_CHANGED = "counted-otp-changed"
        const val COUNTED_INSPECT = "rn-fill-count-inspect"
        const val COUNTED_STATUS_READY = "rn-fill-status-ready"
        const val COUNTED_STATUS_ACCEPTED = "rn-fill-status-accepted"
        const val COUNTED_OTP_IDENTIFIER = "rn-fill-counted-otp"
        const val FIELD_IDENTIFIER = "rn-fill-privacy-field"
        const val PLACEHOLDER_CLEAR_IDENTIFIER = "rn-fill-placeholder-clear-field"
        const val PLAIN_CLEAR_IDENTIFIER = "rn-fill-plain-clear-field"
        const val KEY_EVENT_IDENTIFIER = "rn-fill-key-event-field"
        const val OFFSCREEN_IDENTIFIER = "rn-fill-offscreen-field"
        const val SCROLL_IDENTIFIER = "rn-fill-scroll"
        const val SCROLL_SPACER_IDENTIFIER = "rn-fill-scroll-spacer"
    }
}
