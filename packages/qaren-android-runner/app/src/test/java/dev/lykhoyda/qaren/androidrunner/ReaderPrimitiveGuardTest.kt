package dev.lykhoyda.qaren.androidrunner

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Test

// A reader receipt cannot rule out a second gesture if a new device call bypasses accounting.
class ReaderPrimitiveGuardTest {
    private val methods = "click|longClick|swipe\\w*|drag|scroll|pinchOpen|pinchClose|press\\w+|injectInputEvent|" +
        "startActivity|performAction|performGlobalAction|setText|setPrimaryClip|send\\w*Sync|executeShellCommand"
    private val action = Regex("""(?:\b\w+|[?)\]])\s*(?:\.\s*(?:$methods)\s*\(|::\s*(?:$methods)\b)""")
    private val counted = Regex("""\bgate\.counted\(Primitive\.\w+\)\s*\{\s*$""")

    private fun uncounted(source: String, file: String = ""): List<String> {
        val code = source.replace(Regex("""//[^\n]*|/\*[\s\S]*?\*/"""), "")
        return action.findAll(code).filterNot { call ->
            when {
                // The retained node's callback enters the counted accessibility click in the dispatcher.
                file == "PlayProtectDecline.kt" && call.value == "bound.click(" -> true
                file == "CommandDispatcher.kt" && call.value.endsWith(".executeShellCommand(") -> {
                    val argument = code.substring(call.range.last + 1).substringBefore(')')
                    argument in setOf("FOCUS_DUMP", "NOTIFICATION_DUMP", "WINDOW_TOKENS_DUMP", "\"dumpsys input_method\"")
                }
                else -> counted.containsMatchIn(code.substring(0, call.range.first))
            }
        }.map { it.value }.toList()
    }

    @Test
    fun noDeviceActionOutsideTheGate() {
        val violations = listOf("androidTest", "main").flatMap { set ->
            val root = File("src/$set/java")
            check(root.isDirectory)
            root.walkTopDown().filter { it.extension == "kt" &&
                (!it.name.endsWith("InstrumentedTest.kt") || it.name == "QarenAndroidRunnerInstrumentedTest.kt") &&
                !it.name.endsWith("FixtureActivity.kt") &&
                it.name != "SnapshotForegroundRegressionTest.kt"
            }.flatMap { file -> uncounted(file.readText(), file.name).map { "${file.name}: $it" } }.toList()
        }
        assertEquals(emptyList<String>(), violations)
    }

    @Test
    fun chainedReceiversAndFunctionReferencesCannotHideADeviceCall() {
        assertEquals(4, uncounted("findNode()?.performAction(action); getDevice().click(x,y); bound.click(); device::pressBack").size)
    }

    @Test
    fun catchesAnExtraDirectCallBesideACountedOne() {
        assertEquals(listOf("device.pressBack("), uncounted(
            "gate.counted(Primitive.TAP) { device.click(x, y) }; device.pressBack()"
        ))
    }
}
