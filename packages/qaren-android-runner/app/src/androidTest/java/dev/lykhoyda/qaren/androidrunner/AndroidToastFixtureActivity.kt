/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.widget.TextView
import android.widget.Toast

internal const val TOAST_FIXTURE_TITLE = "Toast fixture ready"
internal const val TOAST_EXTRA_ACTION = "toast_action"
internal const val TOAST_EXTRA_WORDS = "toast_words"
internal const val TOAST_EXTRA_SEQ = "toast_seq"
internal const val TOAST_ACTION_TEXT = "text"
internal const val TOAST_ACTION_CUSTOM = "custom"
internal const val TOAST_ACTION_CANCEL = "cancel"

// The test APK's own process has no Kotlin stdlib at runtime: keep every parameter nullable,
// avoid companion objects, Kotlin string `==`, and non-inline lambdas, and drive toasts via singleTop Intents.
class AndroidToastFixtureActivity : Activity() {
    private var activeToast: Toast? = null
    private var statusView: TextView? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val view = TextView(this)
        view.setText(TOAST_FIXTURE_TITLE)
        statusView = view
        setContentView(view)
        handleIntent(intent)
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    override fun onDestroy() {
        clearToast()
        super.onDestroy()
    }

    @Suppress("DEPRECATION")
    private fun handleIntent(incoming: Intent?) {
        if (incoming == null) return
        val action = incoming.getStringExtra(TOAST_EXTRA_ACTION) ?: return
        val words = incoming.getStringExtra(TOAST_EXTRA_WORDS) ?: ""
        val seq = incoming.getIntExtra(TOAST_EXTRA_SEQ, 0)
        if (TOAST_ACTION_TEXT.equals(action)) {
            clearToast()
            val toast = Toast.makeText(this, words, Toast.LENGTH_LONG)
            toast.show()
            activeToast = toast
            statusView?.setText("$TOAST_FIXTURE_TITLE #$seq")
        } else if (TOAST_ACTION_CUSTOM.equals(action)) {
            clearToast()
            val label = TextView(this)
            label.setText(words)
            val toast = Toast(this)
            toast.duration = Toast.LENGTH_LONG
            toast.view = label
            toast.show()
            activeToast = toast
            statusView?.setText("$TOAST_FIXTURE_TITLE #$seq")
        } else if (TOAST_ACTION_CANCEL.equals(action)) {
            clearToast()
            statusView?.setText("$TOAST_FIXTURE_TITLE #$seq")
        }
    }

    private fun clearToast() {
        val toast = activeToast
        if (toast != null) {
            toast.cancel()
            activeToast = null
        }
    }
}
