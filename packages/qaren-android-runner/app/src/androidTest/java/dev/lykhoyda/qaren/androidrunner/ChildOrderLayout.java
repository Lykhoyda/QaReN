/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner;

import android.content.Context;
import android.graphics.Canvas;
import android.os.Build;
import android.view.View;
import android.widget.FrameLayout;

/**
 * Paints like React Native's view group: each raised child gets its own Z section, so children paint in child
 * order, while Android still reports their drawing order sorted by elevation.
 *
 * <p>Java, because Kotlin checks an override's non-null parameters through its stdlib, which the fixture's
 * process does not have.
 */
final class ChildOrderLayout extends FrameLayout {
    ChildOrderLayout(Context context) {
        super(context);
    }

    @Override
    protected boolean drawChild(Canvas canvas, View child, long drawingTime) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || child.getElevation() <= 0) {
            return super.drawChild(canvas, child, drawingTime);
        }
        canvas.enableZ();
        boolean more = super.drawChild(canvas, child, drawingTime);
        canvas.disableZ();
        return more;
    }
}
