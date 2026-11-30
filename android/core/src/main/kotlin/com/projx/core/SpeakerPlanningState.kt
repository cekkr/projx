package com.projx.core

/** The recipient's own state from the planner (PROTOCOL §6). */
data class SpeakerPlanningState(
    val state: State,
    val planVersion: Long,
    val bandLimited: Boolean,
) {
    enum class State(val wireName: String) {
        WAITING("waiting"),
        UNMEASURED("unmeasured"),
        ALIGNED("aligned"),
        WAVEFRONT("wavefront"),
        RELAY("relay"),
        LATE("late"),
        EXCLUDED("excluded"),
        INCOHERENT("incoherent"),
        INFEASIBLE("infeasible"),
        REJECTED("rejected");

        val isPlaying: Boolean get() = this == ALIGNED || this == WAVEFRONT || this == RELAY
    }

    companion object {
        internal fun parse(fields: Map<*, *>): SpeakerPlanningState? {
            val state = State.entries.find { it.wireName == fields["state"] } ?: return null
            val version = SpeakerPlan.jsonInteger(fields["planVersion"]) ?: return null
            if (version < 0) return null
            val bandLimited = fields.containsKey("bandLimited")
            if (bandLimited && (fields["bandLimited"] != true || version == 0L || !state.isPlaying)) return null
            return SpeakerPlanningState(state, version, bandLimited)
        }
    }
}
