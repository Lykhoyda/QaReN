/*
 * Copyright (c) 2026 Anton Lykhoyda
 * SPDX-License-Identifier: MIT
 */
package dev.lykhoyda.qaren.androidrunner

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.FilterInputStream
import java.io.InputStream
import java.io.SequenceInputStream
import java.nio.channels.Channels
import java.nio.channels.Pipe
import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

// ANDROID_TOAST_V1: parses NotificationManagerService toast queues across Android 9+ and drains pipes to EOF without EPIPE.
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
        assertEquals(
            ToastProbe.State.Shown("Tulip total"),
            ToastProbe.evaluate(app, ToastProbe.parseToastQueue(dump11)),
        )
    }

    @Test
    fun reportsCustomViewSdk29TargetAndLegacyToastsAsUnreadable() {
        val customDump = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    CustomToastRecord{f00ba7 12345:$app/u0a214 isSystemToast=false token=android.os.BinderProxy@333 callback=android.app.ITransientNotification\$Stub\$Proxy@444 duration=1}\n" +
            "  \n" +
            "  mMaxPackageEnqueueRate=5.0\n"
        assertEquals(
            ToastProbe.State.Unreadable(ToastProbe.UnreadableReason.CUSTOM),
            ToastProbe.evaluate(app, ToastProbe.parseToastQueue(customDump)),
        )

        // Android 9 and 10 omit the closing brace in ToastRecord.toString().
        val legacyDump = "Current Notification Manager state:\n" +
            "  Toast Queue:\n" +
            "    ToastRecord{c0ffee pkg=$app callback=android.app.ITransientNotification\$Stub\$Proxy@555 duration=0\n" +
            "  \n" +
            "  Notification List:\n"
        assertEquals(
            ToastProbe.State.Unreadable(ToastProbe.UnreadableReason.CUSTOM),
            ToastProbe.evaluate(app, ToastProbe.parseToastQueue(legacyDump)),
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

    private val head = "Current Notification Manager state:\n"
    private val tulip = "$head  Toast Queue:\n    TextToastRecord{abc 1:$app/u0a1 isSystemToast=false token=b@1 " +
        "text=Tulip total duration=1}\n  \n  Notification List:\n"
    private val shown = ToastProbe.State.Shown("Tulip total")
    private val late = ToastProbe.State.Unreadable(ToastProbe.UnreadableReason.LATE)
    private val refused = ToastProbe.State.Unreadable(ToastProbe.UnreadableReason.PROBE_UNAVAILABLE)

    private fun reads(name: String = "qaren-toast") =
        Thread.getAllStackTraces().keys.count { it.name.startsWith(name) }

    private fun awaitNoReads(name: String = "qaren-toast") {
        while (reads(name) > 0) Thread.sleep(1L)
    }

    // Source: the README's promises that the list makes no step wait for a toast, and that a later screen read brings one
    // that was late. At most four reads are out at once.
    @Test(timeout = 20_000L)
    fun readsBesideTheLooksNeverMakeOneWaitNorPileUpAndTellTheNextLookOnceWhatTheyFoundLate() {
        // A dump that hangs before its first byte, or after the toasts.
        for (hangsFirst in listOf(true, false)) {
            val released = CountDownLatch(1)
            val opened = AtomicInteger()
            val started = System.nanoTime()
            val looks = List(12) { look ->
                ToastProbe.beside("$look", app) {
                    opened.incrementAndGet()
                    val hang = object : InputStream() {
                        override fun read(): Int = -1.also { released.await() }
                    }
                    if (hangsFirst) SequenceInputStream(hang, tulip.byteInputStream())
                    else SequenceInputStream(tulip.byteInputStream(), hang)
                }.also { if (!hangsFirst) awaitNoReads("qaren-toast-beside") }
            }
            val answers = looks.map { it() }
            val elapsedMs = (System.nanoTime() - started) / 1_000_000L
            assertTrue("The looks waited ${elapsedMs}ms", elapsedMs < 1_000L)
            assertTrue("${reads()} threads for ${looks.size} looks", reads() <= 8)
            released.countDown()
            awaitNoReads()
            val inTime = if (hangsFirst) late else shown
            assertEquals(List(4) { inTime } + List(8) { refused }, answers)
            assertEquals(4, opened.get())

            val found = if (hangsFirst) listOf("0", "1", "2", "3").associateWith { shown } else emptyMap()
            assertEquals(found, ToastProbe.foundLate())
            assertEquals(emptyMap<String, ToastProbe.State>(), ToastProbe.foundLate())
            val next = ToastProbe.beside("next", app) { head.byteInputStream() }
            awaitNoReads()
            assertEquals(ToastProbe.State.Absent, next())
        }
    }

    // Source: a read that did not finish counts as unread. A short toast is gone after two seconds, so a queue that opens
    // that late says nothing about the look. The dump is still read to its end, or Android 9 and older break.
    @Test(timeout = 20_000L)
    fun aQueueThatOpensAfterTheToastOfItsLookCanBeGoneIsUnreadHoweverItsResultArrives() {
        val ended = AtomicInteger()
        val slow = {
            Thread.sleep(2_000L)
            object : FilterInputStream(head.byteInputStream()) {
                override fun close() {
                    if (read() < 0) ended.incrementAndGet()
                    super.close()
                }
            }
        }
        val asked = ToastProbe.beside("asked-early", app, slow)
        val direct = ToastProbe.beside("asked-late", app, slow)
        assertEquals(late, asked())
        awaitNoReads()
        assertEquals(refused, direct())
        assertEquals(mapOf("asked-early" to refused), ToastProbe.foundLate())
        assertEquals(2, ended.get())
    }

    // Source: at most four reads are out at once, and each late one is told once, also when looks come together.
    @Test(timeout = 60_000L)
    fun looksThatComeTogetherTakeFourPlacesAndTellEachLateToastOnce() {
        val callers = Executors.newFixedThreadPool(8)
        fun <T> together(call: (Int) -> T): List<T> {
            val gate = CyclicBarrier(8)
            return List(8) { callers.submit(Callable { gate.await(); call(it) }) }.map { it.get() }
        }
        try {
            repeat(ROUNDS) { round ->
                val released = CountDownLatch(1)
                val answers = together { look ->
                    ToastProbe.beside("$look", app) {
                        released.await()
                        tulip.byteInputStream()
                    }()
                }
                released.countDown()
                awaitNoReads()
                assertEquals("round $round", 4, answers.count { it == late })
                assertEquals("round $round", 4, answers.count { it == refused })
                val told = together { ToastProbe.foundLate() }.flatMap { it.entries }.map { it.key to it.value }
                val expected = answers.indices.filter { answers[it] == late }.map { "$it" to shown }
                assertEquals("round $round", expected, told.sortedBy { it.first })
            }
        } finally {
            callers.shutdownNow()
        }
    }

    @Test
    fun drainsRealPosixPipesPast256KiBAfterEarlyHeaderAndAfterTimeoutWithoutBrokenPipe() {
        // 1. Short dump at EOF (available() returns 0 at EOF on a real POSIX pipe).
        Pipe.open().let { pipe ->
            val shortAtEof = "Current Notification Manager state:\n" +
                "  Toast Queue:\n" +
                "    TextToastRecord{abc 1:$app/u0a1 isSystemToast=false token=b@1 text=Tulip total duration=1}\n" +
                "  \n"
            Channels.newOutputStream(pipe.sink()).use { out ->
                out.write(shortAtEof.toByteArray(Charsets.UTF_8))
            }
            val started = System.nanoTime()
            val slice = ToastProbe.readNotificationHeader(Channels.newInputStream(pipe.source()), timeoutMs = 1_500L)
            val elapsedMs = (System.nanoTime() - started) / 1_000_000L
            assertTrue("EOF pipe read took ${elapsedMs}ms", elapsedMs < 500L)
            assertEquals(
                listOf(ToastProbe.QueuedToast(app, "Tulip total")),
                slice?.let(ToastProbe::parseToastQueue),
            )
        }

        // 2. Writer sends about 290 KiB (> 64 KiB kernel pipe buffer) after the toast header; reader returns the header
        // early AND drains all of it to EOF so the writer sees zero Broken pipe (Android 6-9 safety).
        Pipe.open().let { pipe ->
            val headerBytes = (
                "Current Notification Manager state:\n" +
                    "  Toast Queue:\n" +
                    "    TextToastRecord{abc 1:$app/u0a1 isSystemToast=false token=b@1 text=Poppy \u2068total\u2069 duration=1}\n" +
                    "  \n" +
                    "  Notification List:\n"
                ).toByteArray(Charsets.UTF_8)
            val tailChunk = "    NotificationRecord(0x12345678: pkg=com.other.archive)\n".repeat(64).toByteArray(Charsets.UTF_8)
            val tailRepeats = 80 // > 280 KiB after the header
            val writerError = AtomicReference<Throwable?>(null)
            val written = AtomicInteger(0)
            val writer = Thread {
                try {
                    Channels.newOutputStream(pipe.sink()).use { out ->
                        var offset = 0
                        while (offset < headerBytes.size) {
                            val step = minOf(7, headerBytes.size - offset)
                            out.write(headerBytes, offset, step)
                            out.flush()
                            written.addAndGet(step)
                            offset += step
                        }
                        Thread.sleep(220L)
                        repeat(tailRepeats) {
                            out.write(tailChunk)
                            written.addAndGet(tailChunk.size)
                        }
                        out.flush()
                    }
                } catch (t: Throwable) {
                    writerError.set(t)
                }
            }.apply {
                isDaemon = true
                start()
            }
            val earlyStart = System.nanoTime()
            val slice = ToastProbe.readNotificationHeader(Channels.newInputStream(pipe.source()), timeoutMs = 1_500L)
            val earlyMs = (System.nanoTime() - earlyStart) / 1_000_000L
            assertTrue("Header did not return before delayed 280 KiB tail (${earlyMs}ms)", earlyMs < 190L)
            writer.join(5_000L)
            assertTrue("Writer thread did not finish draining", !writer.isAlive)
            assertNull("Writer hit broken pipe: ${writerError.get()}", writerError.get())
            assertEquals(headerBytes.size + tailRepeats * tailChunk.size, written.get())
            assertTrue(slice != null && slice.length < 4096)
            assertEquals(
                listOf(ToastProbe.QueuedToast(app, "Poppy \u2068total\u2069")),
                ToastProbe.parseToastQueue(slice!!),
            )
        }

        // 3. Slow writer exceeds timeoutMs, then writes > 128 KiB and closes: caller gets null at timeoutMs
        // and the background worker still drains the late output without causing EPIPE on the writer.
        Pipe.open().let { pipe ->
            val tailChunk = "    NotificationRecord(0x12345678: pkg=com.other.archive)\n".repeat(64).toByteArray(Charsets.UTF_8)
            val writerError = AtomicReference<Throwable?>(null)
            val writer = Thread {
                try {
                    Channels.newOutputStream(pipe.sink()).use { out ->
                        out.write("Current Notification Manager state:\n  Toast Queue:\n".toByteArray(Charsets.UTF_8))
                        out.flush()
                        Thread.sleep(320L)
                        repeat(40) { out.write(tailChunk) }
                        out.flush()
                    }
                } catch (t: Throwable) {
                    writerError.set(t)
                }
            }.apply {
                isDaemon = true
                start()
            }
            val timeoutStart = System.nanoTime()
            val slice = ToastProbe.readNotificationHeader(Channels.newInputStream(pipe.source()), timeoutMs = 60L)
            val timeoutElapsedMs = (System.nanoTime() - timeoutStart) / 1_000_000L
            assertNull(slice)
            assertTrue("Timeout did not return promptly (${timeoutElapsedMs}ms)", timeoutElapsedMs < 260L)
            writer.join(5_000L)
            assertTrue("Slow writer thread did not finish draining", !writer.isAlive)
            assertNull("Slow writer hit broken pipe after timeout: ${writerError.get()}", writerError.get())
        }

        val malformed = "Current Notification Manager state:\n  Toast Queue:\n    MysteryLine without package\n  \n"
        assertNull(ToastProbe.parseToastQueue(malformed))
        assertEquals(
            ToastProbe.State.Unreadable(ToastProbe.UnreadableReason.PROBE_UNAVAILABLE),
            ToastProbe.evaluate(app, ToastProbe.parseToastQueue(malformed)),
        )
    }

    private companion object {
        const val ROUNDS = 200
    }
}
