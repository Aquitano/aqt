import Darwin
import Foundation
import NotchCore

/// Listens on `~/.notch/agents.sock` for one JSON line per connection.
/// Technique reference: devmegablaster/Notch-Pilot (MIT).
final class AgentSocketServer: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.aquitano.notch.agentsocket")
    /// Bound client concurrency so malformed local peers cannot consume the entire
    /// cooperative thread pool. Each read also has one total deadline below.
    private let ioQueue: OperationQueue = {
        let queue = OperationQueue()
        queue.name = "com.aquitano.notch.agentsocket.io"
        queue.qualityOfService = .utility
        queue.maxConcurrentOperationCount = 16
        return queue
    }()

    private var listenFD: Int32 = -1
    private var acceptSource: DispatchSourceRead?
    /// A second app instance that finds a live listener must never unlink that listener's socket.
    private var ownsSocket = false
    private var handler: (@Sendable (HookEnvelope, pid_t) -> Void)?

    /// `onEnvelope` runs on the I/O queue.
    func start(onEnvelope: @escaping @Sendable (HookEnvelope, pid_t) -> Void) {
        queue.async { [weak self] in self?.bind(onEnvelope) }
    }

    func stop() {
        queue.async { [weak self] in self?.teardown() }
    }

    private func bind(_ onEnvelope: @escaping @Sendable (HookEnvelope, pid_t) -> Void) {
        guard listenFD < 0, acceptSource == nil else { return }
        let url = AgentSocket.url
        try? FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        chmod(url.deletingLastPathComponent().path, 0o700)

        let path = url.path
        if FileManager.default.fileExists(atPath: path) {
            // Never steal a live socket from an installed/dev instance. Only unlink
            // when no listener accepts the probe, which identifies a stale node.
            guard !Self.canConnect(to: path) else {
                Log.agents.notice("agent socket already owned by another Notch instance")
                return
            }
            unlink(path)
        }

        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else {
            Log.agents.error("agent socket: socket() failed errno=\(errno)")
            return
        }

        guard let bound = AgentSocket.withAddress(path, { Darwin.bind(fd, $0, $1) }) else {
            Log.agents.error("agent socket: path too long")
            close(fd)
            return
        }
        guard bound == 0 else {
            Log.agents.error("agent socket: bind() failed errno=\(errno)")
            close(fd)
            return
        }
        ownsSocket = true

        chmod(path, 0o600)

        // Non-blocking listen fd so the accept loop drains all pending peers and
        // returns instead of blocking the queue once they're consumed.
        let flags = fcntl(fd, F_GETFL, 0)
        _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)

        guard listen(fd, 8) == 0 else {
            Log.agents.error("agent socket: listen() failed errno=\(errno)")
            close(fd)
            unlink(path)
            ownsSocket = false
            return
        }

        listenFD = fd
        handler = onEnvelope

        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        source.setEventHandler { [weak self] in self?.acceptConnections() }
        acceptSource = source
        source.resume()
        Log.agents.info("agent socket listening at \(path)")
    }

    private func teardown() {
        acceptSource?.cancel()
        acceptSource = nil
        if listenFD >= 0 {
            close(listenFD)
        }
        listenFD = -1
        handler = nil
        ioQueue.cancelAllOperations()
        if ownsSocket {
            unlink(AgentSocket.url.path)
            ownsSocket = false
        }
    }

    private func acceptConnections() {
        while true {
            let client = accept(listenFD, nil, nil)
            if client < 0 {
                if errno == EINTR {
                    continue
                }
                break // EAGAIN/EWOULDBLOCK: drained (other errors: the source re-fires)
            }
            // Snapshot the handler on the accept queue, then hand the blocking
            // read off to a concurrent queue so peers don't serialize.
            let handler = self.handler
            ioQueue.addOperation { [weak self] in
                guard let self else { close(client); return }
                self.handleClient(client, handler: handler)
            }
        }
    }

    private func handleClient(_ client: Int32, handler: (@Sendable (HookEnvelope, pid_t) -> Void)?) {
        defer { close(client) }

        let peer = peerPID(of: client)
        let data = readAll(client, timeout: 2)

        for line in data.split(separator: 0x0A) where !line.isEmpty {
            guard let envelope = try? JSONDecoder().decode(HookEnvelope.self, from: Data(line)) else {
                continue
            }
            // In-process plugins connect directly, so the kernel peer pid is the
            // trustworthy liveness handle. Short-lived hook tools may report their
            // parent agent/shell pid, but those providers do not use pid liveness.
            let pid: pid_t = if envelope.agent == AgentKind.openCode.rawValue || envelope.agent == AgentKind.ohMyPi
                .rawValue
            {
                peer
            } else {
                envelope.pid.map { pid_t($0) } ?? peer
            }
            handler?(envelope, pid)
        }
    }

    private func readAll(_ fd: Int32, timeout: TimeInterval) -> Data {
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        let deadline = DispatchTime.now().uptimeNanoseconds + UInt64(timeout * 1_000_000_000)
        while true {
            let now = DispatchTime.now().uptimeNanoseconds
            guard now < deadline else { break }
            var descriptor = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            let remainingMilliseconds = Int32(min((deadline - now) / 1_000_000, UInt64(Int32.max)))
            let ready = poll(&descriptor, 1, remainingMilliseconds)
            guard ready > 0, descriptor.revents & Int16(POLLIN | POLLHUP) != 0 else { break }
            let n = buffer.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
            guard n > 0 else { break } // 0 = EOF, <0 = error/timeout
            data.append(contentsOf: buffer[0 ..< n])
            // Both bundled clients enforce this cap before sending. Reject a
            // larger local-peer envelope rather than decoding unbounded input.
            if data.count > AgentSocket.maximumEnvelopeBytes {
                return Data()
            }
            // A trailing newline ends the batch: every client writes whole lines,
            // and returning here (instead of waiting for EOF) avoids the 2s timeout.
            if data.last == 0x0A {
                break
            }
        }
        return data
    }

    private static func canConnect(to path: String) -> Bool {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }

        return AgentSocket.withAddress(path) { connect(fd, $0, $1) } == 0
    }

    private func peerPID(of fd: Int32) -> pid_t {
        var pid: pid_t = 0
        var len = socklen_t(MemoryLayout<pid_t>.size)
        guard getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &len) == 0 else { return 0 }
        return pid
    }
}
