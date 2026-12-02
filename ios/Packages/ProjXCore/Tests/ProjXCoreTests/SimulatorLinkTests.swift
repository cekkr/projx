import Foundation
import Testing
@testable import ProjXCore

struct SimulatorLinkTests {
    @Test func acceptsTheSimulatorOnThisMachineOnly() {
        #expect(SimulatorLink.parse(url: "http://127.0.0.1:8790", device: "f40")?.endpoint
            == "http://127.0.0.1:8790/api/bridge?device=f40")
        #expect(SimulatorLink.parse(url: "http://10.0.2.2:8790/", device: "p_1-a")?.endpoint
            == "http://10.0.2.2:8790/api/bridge?device=p_1-a")
        #expect(SimulatorLink.parse(url: "http://localhost:8790", device: "p1") != nil)
        for url in ["https://127.0.0.1:8790", "http://example.com:8790", "http://127.0.0.1", "http://127.0.0.1:8790/api",
                    "http://user@127.0.0.1:8790", "http://127.0.0.1:8790?x=1", "not a url"] {
            #expect(SimulatorLink.parse(url: url, device: "p1") == nil, "\(url)")
        }
        for device in ["", "p1&device=p2", "p 1", "é", String(repeating: "a", count: 33)] {
            #expect(SimulatorLink.parse(url: "http://127.0.0.1:8790", device: device) == nil, "\(device)")
        }
        #expect(SimulatorLink.parse(url: nil, device: "p1") == nil)
        #expect(SimulatorLink.parse(url: "http://127.0.0.1:8790", device: nil) == nil)
    }

    @Test func forwardsOnlySimulatorMethods() {
        #expect(SimulatorLink.forwards("party.nearby"))
        #expect(SimulatorLink.forwards("party.join"))
        #expect(SimulatorLink.forwards("party.leave"))
        #expect(SimulatorLink.forwards("simulator.listen"))
        #expect(!SimulatorLink.forwards("simulator.stopListening"))
        #expect(!SimulatorLink.forwards("app.info"))
        #expect(!SimulatorLink.forwards("alignment.compute"))
    }

    @Test func repliesAreCheckedEnvelopes() {
        guard case .success(let result) = SimulatorLink.response(fromReply: ["id": 3, "ok": true, "result": ["sets": []]]) else {
            Issue.record("expected success")
            return
        }
        #expect(result.keys.sorted() == ["sets"])
        guard case .failure(let code, let message) = SimulatorLink.response(
            fromReply: ["ok": false, "error": ["code": "session_not_found", "message": "gone"]]) else {
            Issue.record("expected failure")
            return
        }
        #expect(code == "session_not_found" && message == "gone")
        for reply: Any? in [nil, "text", ["ok": true], ["ok": true, "result": 1], ["ok": false, "error": ["code": "Bad Code", "message": ""]]] {
            guard case .failure(let code, _) = SimulatorLink.response(fromReply: reply) else {
                Issue.record("expected failure for \(String(describing: reply))")
                continue
            }
            #expect(code == "invalid_response")
        }
        guard case .failure(let unreachable, _) = SimulatorLink.unreachable("timed out") else {
            Issue.record("expected failure")
            return
        }
        #expect(unreachable == "simulator_unreachable")
    }
}
