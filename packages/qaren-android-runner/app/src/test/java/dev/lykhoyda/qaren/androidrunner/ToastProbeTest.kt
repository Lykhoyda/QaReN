/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.channels.Channels
import java.nio.channels.Pipe

// ANDROID_TOAST_V1: parses NotificationManagerService toast queues across Android 10+ and reads real OS pipes without hanging at EOF.
class ToastProbeTest {
    private val app = "com.rndevagent.testapp"
    private val other = "com.other.app"

    @Test
    fun parsesAndroid11And16TextToastsWithUnseenMarksAndMultilineText() {
        val dump16 = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    TextToastRecord{a1b2c3d 12345:$app/u0a214 isSystemToast=false token=android.os.BinderProxy@111 text=Poppy \u2068total\u2069 duration=1}\n" +
            "    TextToastRecord{e4f5a6b 12345:$app/u0a214 isSystemToast=false token=android.os.BinderProxy@222 text=First line\n  Notification List:\nvalue duration=0} still toast duration=0}\n" +
            "  \n" +
            "  Notification List:\n" +
            "    NotificationRecord(0x999: pkg=$app)\n"
        val queue = ToastProbe.parseToastQueue(dump16)
        assertEquals(
            listOf(
                ToastProbe.QueuedToast(app, "Poppy \u2068total\u2069"),
                ToastProbe.QueuedToast(app, "First line\n  Notification List:\nvalue duration=0} still toast"),
            ),
            queue,
        )
        assertEquals(
            ToastProbe.State.Shown(
                text = "Poppy \u2068total\u2069",
                queuedTexts = listOf("First line\n  Notification List:\nvalue duration=0} still toast"),
                queuedUnreadable = false,
            ),
            ToastProbe.evaluate(app, queue),
        )

        val dump11 = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    TextToastRecord{a1b2c3d 12345:$app/u0a214 token=android.os.BinderProxy@111 text=Tulip total duration=1}\n" +
            "  \n" +
            "  mMaxPackageEnqueueRate=5.0\n"
        val queue11 = ToastProbe.parseToastQueue(dump11)
        assertEquals(
            ToastProbe.State.Shown("Tulip total"),
            ToastProbe.evaluate(app, queue11),
        )
    }

    @Test
    fun reportsCustomViewSdk29TargetAndAndroid10ToastsAsUnreadable() {
        val customDump = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    CustomToastRecord{f00ba7 12345:$app/u0a214 isSystemToast=false token=android.os.BinderProxy@333 callback=android.app.ITransientNotification\$Stub\$Proxy@444 duration=1}\n" +
            "  \n" +
            "  mMaxPackageEnqueueRate=5.0\n"
        assertEquals(
            ToastProbe.State.Unreadable(ToastProbe.UnreadableReason.CUSTOM),
            ToastProbe.evaluate(app, ToastProbe.parseToastQueue(customDump)),
        )

        // Android 10 omits the closing brace in ToastRecord.toString().
        val android10Dump = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    ToastRecord{c0ffee pkg=$app callback=android.app.ITransientNotification\$Stub\$Proxy@555 duration=0\n" +
            "  \n" +
            "  Notification List:\n"
        assertEquals(
            ToastProbe.State.Unreadable(ToastProbe.UnreadableReason.CUSTOM),
            ToastProbe.evaluate(app, ToastProbe.parseToastQueue(android10Dump)),
        )
    }

    @Test
    fun ignoresOtherPackagesAndReportsOwnQueuedToastsBehindThem() {
        val emptyDump = "Current Notification Manager state:\n  mMaxPackageEnqueueRate=5.0\n"
        assertEquals(emptyList<ToastProbe.QueuedToast>(), ToastProbe.parseToastQueue(emptyDump))
        assertEquals(ToastProbe.State.Absent, ToastProbe.evaluate(app, ToastProbe.parseToastQueue(emptyDump)))

        val otherFront = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    TextToastRecord{111 999:$other/u0a999 isSystemToast=false token=android.os.BinderProxy@1 text=Foreign toast duration=1}\n" +
            "  \n" +
            "  mMaxPackageEnqueueRate=5.0\n"
        assertEquals(
            ToastProbe.State.Absent,
            ToastProbe.evaluate(app, ToastProbe.parseToastQueue(otherFront)),
        )

        val queuedBehindOther = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    TextToastRecord{111 999:$other/u0a999 isSystemToast=false token=android.os.BinderProxy@1 text=Foreign toast duration=1}\n" +
            "    TextToastRecord{222 12345:$app/u0a214 isSystemToast=false token=android.os.BinderProxy@2 text=Tulip total duration=1}\n" +
            "  \n" +
            "  mMaxPackageEnqueueRate=5.0\n"
        assertEquals(
            ToastProbe.State.Pending("Tulip total"),
            ToastProbe.evaluate(app, ToastProbe.parseToastQueue(queuedBehindOther)),
        )
    }

    @Test
    fun readsFromRealPosixPipeAtEofChunkedUtf8EarlyCutAndStallTimeout() {
        // 1. Short dump on a real OS pipe that closes right at EOF (available() returns 0 at EOF).
        Pipe.open().let { pipe ->
            val shortAtEof = "Current Notification Manager state:\n" +
                "  Toast Queue:\n" +
                "    TextToastRecord{abc 1:$app/u0a1 isSystemToast=false token=b@1 text=Tulip total duration=1}\n" +
                "  \n"
            Channels.newOutputStream(pipe.sink()).use { out ->
                out.write(shortAtEof.toByteArray(Charsets.UTF_8))
            }
            val started = System.nanoTime()
            val slice = Channels.newInputStream(pipe.source()).use { input ->
                ToastProbe.readNotificationHeader(input, timeoutMs = 1_500L)
            }
            val elapsedMs = (System.nanoTime() - started) / 1_000_000L
            assertTrue("EOF pipe read took ${elapsedMs}ms", elapsedMs < 500L)
            assertEquals(
                listOf(ToastProbe.QueuedToast(app, "Tulip total")),
                slice?.let(ToastProbe::parseToastQueue),
            )
        }

        // 2. Chunked 7-byte writes splitting multi-byte UTF-8 marks, followed by a large open archive tail.
        Pipe.open().let { pipe ->
            val header = "Current Notification Manager state:\n" +
                "  Toast Queue:\n" +
                "    TextToastRecord{abc 1:$app/u0a1 isSystemToast=false token=b@1 text=Poppy \u2068total\u2069 duration=1}\n" +
                "  \n" +
                "  Notification List:\n"
            val writerHold = Thread {
                try {
                    val out = Channels.newOutputStream(pipe.sink())
                    val bytes = header.toByteArray(Charsets.UTF_8)
                    var offset = 0
                    while (offset < bytes.size) {
                        val step = minOf(7, bytes.size - offset)
                        out.write(bytes, offset, step)
                        out.flush()
                        offset += step
                    }
                    // Keep the writer open for up to 2 s to prove the reader returns as soon as the toast header ends.
                    Thread.sleep(2_000L)
                    out.close()
                } catch (_: Exception) {
                }
            }.apply {
                isDaemon = true
                start()
            }
            val started = System.nanoTime()
            val slice = Channels.newInputStream(pipe.source()).use { input ->
                ToastProbe.readNotificationHeader(input, timeoutMs = 1_500L)
            }
            val elapsedMs = (System.nanoTime() - started) / 1_000_000L
            writerHold.interrupt()
            assertTrue("Early-cut pipe read took ${elapsedMs}ms", elapsedMs < 500L)
            assertTrue(slice != null && slice.length < 512)
            assertEquals(
                listOf(ToastProbe.QueuedToast(app, "Poppy \u2068total\u2069")),
                ToastProbe.parseToastQueue(slice!!),
            )
        }

        // 3. Stalled real OS pipe whose writer never sends a closing newline fails closed at timeoutMs.
        Pipe.open().let { pipe ->
            val sink = pipe.sink()
            val source = pipe.source()
            try {
                val out = Channels.newOutputStream(sink)
                out.write("Current Notification Manager state:\n  Toast Queue:\n".toByteArray(Charsets.UTF_8))
                out.flush()
                val slice = ToastProbe.readNotificationHeader(
                    Channels.newInputStream(source),
                    timeoutMs = 80L,
                    onAbort = { runCatching { source.close() } },
                )
                assertNull(slice)
            } finally {
                runCatching { source.close() }
                runCatching { sink.close() }
            }
        }

        val malformed = "Current Notification Manager state:\n  Toast Queue:\n    MysteryLine without package\n  \n"
        assertNull(ToastProbe.parseToastQueue(malformed))
        assertEquals(
            ToastProbe.State.Unreadable(ToastProbe.UnreadableReason.PROBE_UNAVAILABLE),
            ToastProbe.evaluate(app, ToastProbe.parseToastQueue(malformed)),
        )
    }
}
