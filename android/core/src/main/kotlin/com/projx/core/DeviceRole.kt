package com.projx.core

/** Role a device plays in a session. [wireName] is the value defined in `docs/PROTOCOL.md`. */
enum class DeviceRole(val wireName: String) {
    /** The DJ device: owns the session, the audio source, and the reference clock. */
    HOST("host"),

    /** A peer device that plays the session audio through its own output. */
    SPEAKER("speaker"),
}
