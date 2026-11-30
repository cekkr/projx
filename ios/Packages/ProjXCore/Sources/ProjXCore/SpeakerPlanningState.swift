import CoreFoundation
import Foundation

/// The recipient's own state from the planner (PROTOCOL §6).
public struct SpeakerPlanningState: Sendable, Equatable {
    public enum State: String, Sendable {
        case waiting, unmeasured, aligned, wavefront, relay, late, excluded, incoherent, infeasible, rejected

        public var isPlaying: Bool {
            self == .aligned || self == .wavefront || self == .relay
        }
    }

    public let state: State
    public let planVersion: Int64
    public let bandLimited: Bool

    static func parse(_ fields: [String: Any]) -> Self? {
        guard let name = fields["state"] as? String, let state = State(rawValue: name),
              let version = SpeakerPlan.integer(fields["planVersion"]), version >= 0
        else { return nil }
        if let value = fields["bandLimited"] {
            guard let flag = value as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID(),
                  flag.boolValue, version > 0, state.isPlaying
            else { return nil }
        }
        return Self(state: state, planVersion: version, bandLimited: fields["bandLimited"] != nil)
    }
}
