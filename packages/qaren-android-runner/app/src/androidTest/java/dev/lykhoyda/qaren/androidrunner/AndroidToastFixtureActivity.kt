/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import android.app.Activity
import android.os.Bundle
import android.widget.TextView
import android.widget.Toast

class AndroidToastFixtureActivity : Activity() {
    private var activeToast: Toast? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        current = this
        setContentView(TextView(this).apply { text = TITLE })
    }

    override fun onDestroy() {
        cancelToast()
        if (current === this) current = null
        super.onDestroy()
    }

    fun showTextToast(words: String) {
        cancelToast()
        activeToast = Toast.makeText(this, words, Toast.LENGTH_LONG).also { it.show() }
    }

    @Suppress("DEPRECATION")
    fun showCustomToast(words: String) {
        cancelToast()
        activeToast = Toast(this).apply {
            duration = Toast.LENGTH_LONG
            view = TextView(this@AndroidToastFixtureActivity).apply { text = words }
        }.also { it.show() }
    }

    fun cancelToast() {
        activeToast?.cancel()
        activeToast = null
    }

    companion object {
        const val TITLE = "Toast fixture ready"
        @Volatile var current: AndroidToastFixtureActivity? = null
    }
}
