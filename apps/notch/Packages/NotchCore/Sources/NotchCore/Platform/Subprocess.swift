import Foundation

package struct SubprocessResult: Sendable {
    package let status: Int32
    package let output: Data
    package let errorOutput: Data
    package let timedOut: Bool

    package var outputText: String {
        String(data: output, encoding: .utf8) ?? ""
    }

    package var errorText: String {
        String(data: errorOutput, encoding: .utf8) ?? ""
    }
}

package enum Subprocess {
    /// Blocks until the command ends, so call it off the main actor. Throws only when the command cannot start; a
    /// command that outlives `timeout` is killed and reported through `timedOut`.
    package static func run(
        _ path: String,
        _ arguments: [String],
        timeout: TimeInterval? = nil
    ) throws -> SubprocessResult {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: path)
        process.arguments = arguments
        let output = PipeReader()
        let errorOutput = PipeReader()
        process.standardOutput = output.pipe
        process.standardError = errorOutput.pipe
        let exited = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in exited.signal() }
        try process.run()

        // Both pipes drain while the command runs, or it would block on whichever one fills up.
        output.start()
        errorOutput.start()

        var timedOut = false
        if let timeout, exited.wait(timeout: .now() + timeout) == .timedOut {
            timedOut = true
            process.terminate()
            if exited.wait(timeout: .now() + 0.5) == .timedOut {
                kill(process.processIdentifier, SIGKILL)
            }
        }
        process.waitUntilExit()
        // A child of the command can hold a pipe open after it, so a caller with a deadline does not wait for that.
        let drainDeadline = timeout == nil ? DispatchTime.distantFuture : .now() + 1
        return SubprocessResult(
            status: process.terminationStatus,
            output: output.data(by: drainDeadline),
            errorOutput: errorOutput.data(by: drainDeadline),
            timedOut: timedOut
        )
    }
}

private final class PipeReader: @unchecked Sendable {
    let pipe = Pipe()
    private let done = DispatchSemaphore(value: 0)
    private var data = Data()

    func start() {
        DispatchQueue.global(qos: .utility).async {
            self.data = self.pipe.fileHandleForReading.readDataToEndOfFile()
            self.done.signal()
        }
    }

    /// Reads `data` only after the reader finished, so the two threads never touch it at once.
    func data(by deadline: DispatchTime) -> Data {
        done.wait(timeout: deadline) == .success ? data : Data()
    }
}
