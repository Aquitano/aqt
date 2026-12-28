import Foundation
@testable import NotchCore
import Testing

struct SubprocessTests {
    @Test func capturesBothStreamsLargerThanAPipeBuffer() throws {
        let script = "head -c 300000 /dev/zero; head -c 300000 /dev/zero >&2; exit 3"
        let result = try Subprocess.run("/bin/sh", ["-c", script], timeout: 20)
        #expect(result.output.count == 300_000)
        #expect(result.errorOutput.count == 300_000)
        #expect(result.status == 3)
        #expect(!result.timedOut)
    }

    @Test func killsACommandThatIgnoresTermination() throws {
        let started = Date()
        let result = try Subprocess.run("/bin/sh", ["-c", "trap '' TERM; while :; do :; done"], timeout: 0.2)
        #expect(result.timedOut)
        #expect(Date().timeIntervalSince(started) < 10)
    }
}
