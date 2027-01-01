/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner;

import android.view.View;
import android.view.accessibility.AccessibilityNodeInfo;

/**
 * Reports its view as android.view.View, as React Native does for the link role among others.
 *
 * <p>Java, for the same reason as {@link ChildOrderLayout}.
 */
final class PlainViewRole extends View.AccessibilityDelegate {
    @Override
    public void onInitializeAccessibilityNodeInfo(View host, AccessibilityNodeInfo info) {
        super.onInitializeAccessibilityNodeInfo(host, info);
        info.setClassName(View.class.getName());
    }
}
