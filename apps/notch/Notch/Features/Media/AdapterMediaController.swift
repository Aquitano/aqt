import Darwin
import Foundation
import NotchCore

/// System-wide Now Playing via the pinned `mediaremote-adapter` Perl bridge.
///
/// The package framework is embedded and signed but deliberately not linked.
/// `/usr/bin/perl` loads its executable at runtime, so mediaremoted sees the
/// platform Perl process rather than this unentitled app.
@MainActor
final class AdapterMediaController: MediaControlling {
    enum ProbeResult: Sendable, Equatable {
        case available
        case unavailable(String)
    }

    var onUpdate: ((NowPlayingTrack) -> Void)?
    var onArtwork: ((Data?) -> Void)?
    var onStreamEnded: (() -> Void)?

    private enum Command {
        static let probe = "get"
        static let stream = "loop"
        static let playPause = "toggle_play_pause"
        static let next = "next_track"
        static let previous = "previous_track"
        static let seek = "set_time"
        static let shuffle = "toggle_shuffle"
        static let repeatMode = "toggle_repeat"
    }

    private nonisolated static let perlPath = "/usr/bin/perl"
    private let scriptPath: String
    private let frameworkExecutablePath: String

    private var streamProcess: Process?
    private var streamInput: Pipe?
    private var streamOutput: Pipe?
    private let decoder = JSONDecoder()
    private var buffer = Data()
    private var lastArtworkIdentity = ""
    private var lastArtworkByteCount = 0
    private var streamEnded = false

    init?() {
        guard FileManager.default.isExecutableFile(atPath: Self.perlPath),
              let artifacts = Self.locateBundledArtifacts() else { return nil }
        scriptPath = artifacts.script.path
        frameworkExecutablePath = artifacts.frameworkExecutable.path
    }

    private struct Artifacts {
        let script: URL
        let frameworkExecutable: URL
    }

    private nonisolated static func locateBundledArtifacts() -> Artifacts? {
        guard let script = Bundle.main.url(
            forResource: "mediaremote-adapter",
            withExtension: "pl"
        ), let frameworks = Bundle.main.privateFrameworksURL else { return nil }

        let framework = frameworks.appendingPathComponent(
            "MediaRemoteAdapter.framework",
            isDirectory: true
        )
        let candidates = [
            framework.appendingPathComponent("Versions/A/MediaRemoteAdapter"),
            framework.appendingPathComponent("MediaRemoteAdapter"),
        ]
        guard let executable = candidates.first(where: {
            FileManager.default.isExecutableFile(atPath: $0.path)
        }) else { return nil }
        return Artifacts(script: script, frameworkExecutable: executable)
    }

    /// `get` is both a capability test and an ABI/protocol test. A healthy bridge
    /// must exit successfully and emit either `NIL` or a decodable data frame.
    nonisolated func probe() -> ProbeResult {
        let result: SubprocessResult
        do {
            result = try Subprocess.run(
                Self.perlPath, [scriptPath, frameworkExecutablePath, Command.probe], timeout: 5
            )
        } catch {
            return .unavailable("The bundled adapter did not start. \(error.localizedDescription)")
        }
        if result.timedOut {
            return .unavailable("The bundled adapter self-test timed out.")
        }
        guard result.status == 0 else {
            let detail = result.errorText
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .replacingOccurrences(of: "\n", with: " ")
                .prefix(240)
            let suffix = detail.isEmpty ? "" : " \(detail)"
            return .unavailable("The bundled adapter exited with status \(result.status).\(suffix)")
        }
        for line in result.outputText.split(whereSeparator: { $0.isNewline }) {
            if line == "NIL" {
                return .available
            }
            guard let data = String(line).data(using: .utf8),
                  let envelope = try? JSONDecoder().decode(MediaAdapterEnvelope.self, from: data),
                  envelope.type == "data",
                  envelope.payload != nil else { continue }
            return .available
        }
        return .unavailable("The bundled adapter returned no valid self-test response.")
    }

    func start() {
        guard streamProcess == nil else { return }
        streamEnded = false
        buffer.removeAll(keepingCapacity: true)

        let process = Process()
        process.executableURL = URL(fileURLWithPath: Self.perlPath)
        process.arguments = [scriptPath, frameworkExecutablePath, Command.stream]

        let input = Pipe()
        let output = Pipe()
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice

        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let chunk = handle.availableData
            guard !chunk.isEmpty else {
                handle.readabilityHandler = nil
                Task { @MainActor in self?.streamDidEnd() }
                return
            }
            Task { @MainActor in self?.ingest(chunk) }
        }
        process.terminationHandler = { [weak self] _ in
            Task { @MainActor in self?.streamDidEnd() }
        }

        do {
            try process.run()
            streamProcess = process
            streamInput = input
            streamOutput = output
        } catch {
            output.fileHandleForReading.readabilityHandler = nil
            Log.media.error("Failed to start adapter stream: \(error.localizedDescription)")
            streamDidEnd()
        }
    }

    func stop() {
        streamEnded = true
        streamOutput?.fileHandleForReading.readabilityHandler = nil
        try? streamInput?.fileHandleForWriting.close()
        streamProcess?.terminate()
        streamProcess = nil
        streamInput = nil
        streamOutput = nil
        buffer.removeAll(keepingCapacity: false)
    }

    private func streamDidEnd() {
        guard !streamEnded else { return }
        streamEnded = true
        let process = streamProcess
        streamOutput?.fileHandleForReading.readabilityHandler = nil
        try? streamInput?.fileHandleForWriting.close()
        streamProcess = nil
        streamInput = nil
        streamOutput = nil
        buffer.removeAll(keepingCapacity: false)
        if process?.isRunning == true {
            process?.terminate()
        }
        Log.media.notice("mediaremote-adapter stream ended; falling back")
        onStreamEnded?()
    }

    func send(_ command: MediaCommand) {
        let arguments: [String] = switch command {
        case .playPause: [Command.playPause]
        case .next: [Command.next]
        case .previous: [Command.previous]
        case let .seek(position): [Command.seek, String(position)]
        case .toggleShuffle: [Command.shuffle]
        case .toggleRepeat: [Command.repeatMode]
        }

        let line = arguments.joined(separator: " ") + "\n"
        if let process = streamProcess,
           process.isRunning,
           let data = line.data(using: .utf8),
           let handle = streamInput?.fileHandleForWriting
        {
            do {
                try handle.write(contentsOf: data)
                return
            } catch {
                Log.media.notice("Adapter command pipe closed; using one-shot command")
            }
        }

        let oneShot = [scriptPath, frameworkExecutablePath] + arguments
        Task.detached(priority: .userInitiated) {
            _ = try? Subprocess.run(Self.perlPath, oneShot, timeout: 3)
        }
    }

    private func ingest(_ chunk: Data) {
        buffer.append(chunk)
        let newline = UInt8(ascii: "\n")
        while let index = buffer.firstIndex(of: newline) {
            let line = buffer.subdata(in: buffer.startIndex ..< index)
            buffer.removeSubrange(buffer.startIndex ... index)
            guard !line.isEmpty else { continue }
            decodeLine(line)
        }
        // Artwork frames can be large, but an unterminated or malicious stream
        // must not grow memory forever.
        if buffer.count > 16 * 1024 * 1024 {
            Log.media.error("Adapter emitted an oversized unterminated frame")
            buffer.removeAll(keepingCapacity: false)
        }
    }

    private func decodeLine(_ data: Data) {
        if data == Data("NIL".utf8) {
            lastArtworkIdentity = ""
            lastArtworkByteCount = 0
            onUpdate?(.empty)
            onArtwork?(nil)
            return
        }
        guard let envelope = try? decoder.decode(MediaAdapterEnvelope.self, from: data),
              envelope.type == "data",
              let payload = envelope.payload
        else {
            Log.media.error("Adapter emitted an invalid protocol frame")
            return
        }

        let track = payload.track()
        let artwork = payload.artworkData
        onUpdate?(track)

        if track.identity != lastArtworkIdentity {
            lastArtworkIdentity = track.identity
            lastArtworkByteCount = artwork?.count ?? 0
            onArtwork?(artwork)
        } else if let artwork, artwork.count > lastArtworkByteCount {
            // MediaRemote sometimes follows a full-size image with a thumbnail.
            // Upgrade artwork for the same track, but never downgrade it.
            lastArtworkByteCount = artwork.count
            onArtwork?(artwork)
        }
    }
}
