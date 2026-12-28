/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import android.app.Activity
import android.os.Bundle
import android.widget.TextView

// One text that reads "Pewter total". Its direction marks are the only characters on the screen past ASCII.
class UnseenCharactersFixtureActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(TextView(this).apply { text = TEXT })
    }

    companion object {
        const val TEXT = "Pewter \u2068total\u2069"
    }
}
