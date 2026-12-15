package org.castman.service

/** One per slot. Silence is an observation, not a freeze verdict (static content is valid). */
internal class VideoHealth {
    private var display: Int? = null
    private var lastSample = 0L
    private var lastReport = 0L
    private var lastCount = 0L
    private var lastProgress = 0L
    private var quiet = false
    private var task = ""

    private var lowOutput = false
    private var startedAt = 0L

    fun sample(
        now: Long, id: Int?, count: Long, sentAt: Long, taskState: String, beyondRepeatsAt: Long = 0,
    ): Map<String, Any>? {
        if (id == null) {
            display = null
            return null
        }
        val start = display != id
        val elapsed = now - lastSample
        val delta = count - lastCount
        val previous = if (start) now else lastProgress
        if (start) {
            quiet = false
            lowOutput = false
            startedAt = now
        }
        val sourceAge = now - maxOf(startedAt, beyondRepeatsAt)
        val withinRepeatBudget = sourceAge >= 5000
        val progress = !start && delta > 0 && sentAt >= previous
        if (start || progress) lastProgress = if (start) now else sentAt
        val silent = now - lastProgress >= 4000
        val event = when {
            start -> "start"
            progress && quiet -> "send resumed"
            silent && !quiet -> "send quiet"
            elapsed >= 4000 -> "sampling gap"
            withinRepeatBudget != lowOutput -> if (withinRepeatBudget) "within repeat budget" else "above repeat budget"
            task != taskState -> "task changed"
            now - lastReport >= 60000 -> "periodic"
            else -> null
        }
        display = id
        task = taskState
        lastCount = count
        lastSample = now
        quiet = silent
        lowOutput = withinRepeatBudget
        if (event == null) return null
        lastReport = now
        return buildMap {
            put("event", event)
            put("displayId", id)
            put("task", taskState)
            put("withinRepeatBudgetMs", sourceAge)
            if (!start && elapsed > 0) {
                put("sampleMs", elapsed)
                put("sendFps", kotlin.math.round(delta * 10000.0 / elapsed) / 10.0)
                put("sendAgeMs", now - lastProgress)
                if (event == "send resumed") put("sendGapUpperBoundMs", sentAt - previous)
            }
        }
    }
}
