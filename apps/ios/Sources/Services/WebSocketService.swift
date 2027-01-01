import Foundation
import os

// MARK: - ConnectionState

/// WebSocket connection state.
///
/// `.connected` means the relay will deliver a ring to this device: the socket is
/// authenticated AND the server has acknowledged a subscription on every hub the user is a
/// member of. `.subscribing` is the window between the server's `authenticated` reply and
/// the last `subscribed` acknowledgement — the socket is up, but an event published now to a
/// hub not yet acknowledged would reach nobody on this device (#2428).
enum ConnectionState: Equatable, Sendable {
    case disconnected
    case connecting
    case subscribing
    case connected
    case reconnecting(attempt: Int)

    /// The socket is authenticated, whether or not every hub subscription is acknowledged yet.
    /// What the offline banner keys on: REST works as soon as the relay is up.
    var isConnected: Bool { self == .connected || self == .subscribing }

    /// The relay is delivering events from every member hub to this device.
    var isReceiving: Bool { self == .connected }

    var statusColor: String {
        switch self {
        case .connected: return "green"
        case .connecting, .subscribing, .reconnecting: return "yellow"
        case .disconnected: return "red"
        }
    }

    var displayText: String {
        switch self {
        case .disconnected:
            return NSLocalizedString("ws_disconnected", comment: "Disconnected")
        case .connecting:
            return NSLocalizedString("ws_connecting", comment: "Connecting...")
        case .subscribing:
            return NSLocalizedString("ws_subscribing", comment: "Connecting to hubs...")
        case .connected:
            return NSLocalizedString("ws_connected", comment: "Connected")
        case .reconnecting(let attempt):
            return L10n.format("ws_reconnecting", comment: "Reconnecting (%d)...", attempt)
        }
    }
}

// MARK: - AttributedHubEvent

/// A decoded event paired with the hub ID it was received from.
struct AttributedHubEvent: Sendable {
    /// The UUID of the hub this event belongs to (provided directly in the event message).
    let hubId: String
    /// The hub event type decoded from the decrypted event content.
    let event: HubEventType
    /// The call a call event is about (`callId` in the decrypted content), when it names one.
    let callId: String?
    /// The status a `call:update` carries (`status` in the decrypted content).
    let callStatus: CallRecordStatus?

    init(
        hubId: String,
        event: HubEventType,
        callId: String? = nil,
        callStatus: CallRecordStatus? = nil
    ) {
        self.hubId = hubId
        self.event = event
        self.callId = callId
        self.callStatus = callStatus
    }

    /// The call this event says is over, if it says one is.
    ///
    /// The server announces the end of a call as `call:update` with `status: "completed"`
    /// (the `/call-status` webhook, the in-app hang-up and the test simulator all publish
    /// exactly that, after the call row is closed), so the event itself is the fact: no
    /// fetch is needed to know it. `unanswered` is terminal too, and `voicemail:new` means
    /// the call stopped ringing and went to voicemail. `call:ended` is accepted for the same
    /// meaning.
    var endedCallId: String? {
        guard let callId else { return nil }
        switch event {
        case .callEnded, .voicemailNew:
            return callId
        case .callUpdate:
            switch callStatus {
            case .completed, .unanswered: return callId
            case .ringing, .inProgress, nil: return nil
            }
        default:
            return nil
        }
    }
}

// MARK: - HubEventType

/// Known hub event types parsed from decrypted event content's `type` field.
enum HubEventType: String, Sendable {
    case callRing = "call:ring"
    case callAnswered = "call:answered"
    case callUpdate = "call:update"
    case callEnded = "call:ended"
    case shiftStarted = "shift:started"
    case shiftEnded = "shift:ended"
    case shiftUpdate = "shift:update"
    case noteCreated = "note:created"
    case voicemailNew = "voicemail:new"
    case presenceSummary = "presence:summary"
    case presenceDetail = "presence:detail"
    case messageNew = "message:new"
    case messageStatus = "message:status"
    case conversationNew = "conversation:new"
    case conversationAssigned = "conversation:assigned"
    case conversationClosed = "conversation:closed"
    /// A conversation's thread key moved to a new generation (#2961, wire §2.7): a first
    /// open, a claim, a transfer or a rotation of a reader group. Ids only, never key material.
    case conversationThreadKey = "conversation:thread-key"
    case deviceWipe = "device:wipe"
    /// A hub incident opened, updated or closed (`KIND_HUB_INCIDENT`, 1050). A DOORBELL:
    /// the wire payload is exactly `{incidentId, state}` with no `type` field, so it is
    /// recognised by its envelope kind and given this client-side tag. Nothing is taken
    /// from it — the subscriber re-reads the permission-filtered incident GET.
    case hubIncident = "hub:incident"
    /// A hub's chain gained a link, or grants were stored for it (`KIND_HUB_KEYS`, 1060,
    /// #2961). A DOORBELL: the wire payload is exactly `{change}`, recognised by its
    /// envelope kind. The subscriber re-verifies that hub's chain, which re-adopts this
    /// device's grants — a rotation's new epoch is held mid-session (#2831).
    case hubKeys = "hub:keys"
    case unknown
}

// MARK: - Wire message types (internal)

private struct WsChallengeFields: Decodable {
    let nonce: String
}

// WebSocket event messages map to the generated `WsEventMessage`
// (packages/protocol/schemas/firehose.ts). The envelope is still dispatched
// manually because the relay also sends non-event frames (challenge,
// authenticated, subscribed, pong) that are not `WsEventMessage`s.

// MARK: - WebSocketService

/// Native WebSocket client for the Llamenos relay. Uses challenge-response Ed25519 auth,
/// per-hub subscriptions, and epoch-aware AES-256-GCM event decryption.
///
/// Multi-hub routing axiom: the client receives events from EVERY hub the user is a
/// member of, whichever hub is active in the UI. `subscribeToMemberHubs(kinds:)`
/// subscribes to each hub the server lists in its `authenticated` reply — the
/// server-authoritative membership — on every (re)connect. A hub gained while the socket
/// is up is subscribed on it by `syncMemberHubs(_:)` (#4299).
///
/// Event keys change each UTC day, and a hub gained mid-session has keys this device has
/// not fetched. A frame with no key held for its hub and epoch is kept, the keys are asked
/// for once (`refreshEventKeys`, rate-limited), and the kept frames are opened (#4298).
///
/// Readiness (#2428): `connectionState` is `.connected` only once the server has
/// acknowledged (`subscribed`) a subscription covering the requested kinds on EVERY member
/// hub. Between `authenticated` and the last acknowledgement it is `.subscribing`: the
/// socket is up but a ring published now to an unacknowledged hub reaches nobody on this
/// device. Readiness is per hub and independent of the hub active in the UI.
///
/// Usage:
/// ```swift
/// let ws = WebSocketService(cryptoService: cryptoService)
/// let config = try await apiService.fetchAppConfig()
/// guard let url = WebSocketService.relayURL(hubBaseURL: base, advertised: config.wsRelayUrl) else { return }
/// ws.subscribeToMemberHubs(kinds: [1000, 1001, 20000])
/// await ws.connect(to: url, serverPubkey: config.serverPubkey)
/// for await event in ws.attributedEvents {
///     handleEvent(event)
/// }
/// ```
///
/// `@MainActor` (#1920 audit): `connectionState`, `eventCount` and `memberHubIds` are rendered
/// by the dashboard, settings and offline banner on the main thread, but the receive loop
/// wrote them — and `webSocketTask`, `authenticated`, the subscription maps — on the
/// global executor, while `disconnect()` wrote the same fields from its caller's thread.
/// Thread Sanitizer reported `disconnect()` racing `receiveLoop()` on `webSocketTask` in
/// `SecurityHardeningTests`. Isolated, `task.receive()` still suspends off main; only the
/// message handling and state changes run there. `typedContinuationsLock` stays because
/// an `AsyncStream` termination handler runs on whichever thread cancels the consumer.
@MainActor
@Observable
final class WebSocketService {

    // MARK: - Public State

    /// Current connection state, observed by UI for status indicators.
    private(set) var connectionState: ConnectionState = .disconnected

    /// Count of events received since last connect (for diagnostics).
    private(set) var eventCount: Int = 0

    /// Hubs the server says this user is a member of: those of the last `authenticated`
    /// reply, and any it has admitted a subscription for since. Excludes the server's
    /// `global` pseudo-hub. Empty until authenticated.
    private(set) var memberHubIds: [String] = []

    /// Kinds the server has acknowledged (`subscribed`) per hub on the current connection.
    /// Cleared whenever the socket is not authenticated: a subscription belongs to the
    /// connection, so none survives a reconnect until the server acknowledges it again.
    private(set) var acknowledgedKinds: [String: Set<Int>] = [:]

    /// Member hubs this device is receiving events from — acknowledged for every kind it
    /// asked for. A hub missing here but present in `memberHubIds` is one a ring would not reach.
    var receivingHubIds: Set<String> {
        Set(memberHubIds.filter(isReceiving(hubId:)))
    }

    /// Whether an event published to `hubId` now reaches this device.
    func isReceiving(hubId: String) -> Bool {
        guard authenticated,
              let wanted = desiredSubscriptions[hubId],
              let acknowledged = acknowledgedKinds[hubId]
        else { return false }
        return Set(wanted).isSubset(of: acknowledged)
    }

    // MARK: - Dependencies

    private let cryptoService: CryptoService

    // MARK: - Event Stream

    /// Public async stream of decrypted, hub-attributed typed events.
    var attributedEvents: AsyncStream<AttributedHubEvent> {
        AsyncStream { continuation in
            let id = UUID()
            typedContinuationsLock.lock()
            typedContinuations[id] = continuation
            typedContinuationsLock.unlock()
            continuation.onTermination = { [weak self] _ in
                self?.typedContinuationsLock.lock()
                self?.typedContinuations.removeValue(forKey: id)
                self?.typedContinuationsLock.unlock()
            }
        }
    }

    // MARK: - Private Properties

    private var webSocketTask: URLSessionWebSocketTask?
    private var session: URLSession
    private var relayURL: URL?
    private var reconnectAttempt: Int = 0
    private var isIntentionalDisconnect: Bool = false
    private var receiveTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var authenticated: Bool = false
    /// The signing key this socket answered the relay's challenge with: the key the server
    /// routes frames to it by, and so the only target a remote wipe may name.
    private var authenticatedPubkey: String?
    /// The server's Ed25519 key, advertised beside the relay URL. Without it no remote wipe
    /// can be verified, and none is obeyed.
    private var serverPubkey: String?

    /// A remote wipe aimed at this device that passed ``DeviceWipeVerifier`` (#4294). A frame
    /// that did not is logged and dropped, never reported here.
    @ObservationIgnored var onDeviceWipe: (@MainActor (DeviceWipeCommand) -> Void)?

    /// Hub subscriptions this device wants: hubId → kind list. Retained across reconnects.
    /// Wanted, not held — `acknowledgedKinds` is what the server confirmed.
    private var desiredSubscriptions: [String: [Int]] = [:]
    /// Subscriptions buffered before auth completes; flushed in handleAuthenticated().
    private var pendingSubscriptions: [(hubId: String, kinds: [Int])] = []
    /// Kinds to subscribe on every member hub after each authentication, or nil when
    /// `subscribeToMemberHubs(kinds:)` has not been called.
    private var memberHubKinds: [Int]?
    /// The hubs the app's own hub list names (`syncMemberHubs(_:)`). One the socket does
    /// not yet know as a membership is asked for; the server decides.
    private var listedHubIds: Set<String> = []

    /// Asks the server for the current event keys and stores them. False when it could not.
    @ObservationIgnored var refreshEventKeys: (@MainActor () async -> Bool)?
    /// The shortest time between two of those requests.
    private let eventKeyRefreshInterval: Duration
    private var lastEventKeyRefresh: ContinuousClock.Instant?
    private var eventKeyRefreshTask: Task<Void, Never>?
    /// Frames that arrived with no key held, oldest first, waiting for the next refresh.
    private var framesAwaitingKeys: [WsEventMessage] = []
    private static let maxFramesAwaitingKeys = 64

    private let logger = Logger(subsystem: "org.llamenos.hotline", category: "Relay")

    /// Guarded by `typedContinuationsLock`, not by the main actor: a stream's
    /// `onTermination` handler removes its entry from whichever thread cancels the consumer.
    @ObservationIgnored nonisolated(unsafe) private var typedContinuations: [UUID: AsyncStream<AttributedHubEvent>.Continuation] = [:]
    private let typedContinuationsLock = NSLock()

    private let exponentialBackoffAttempts = 10
    private let baseReconnectDelay: TimeInterval = 1.0
    private let maxReconnectDelay: TimeInterval = 60.0

    // MARK: - Initialization

    /// Certificate pinning delegate retained by the WebSocket URLSession (NS-2).
    private let pinningDelegate = CertificatePinningDelegate()

    init(cryptoService: CryptoService, eventKeyRefreshInterval: Duration = .seconds(30)) {
        self.cryptoService = cryptoService
        self.eventKeyRefreshInterval = eventKeyRefreshInterval
        let config = URLSessionConfiguration.default
        // #1915: the relay owns its own retry policy (`handleDisconnect`: exponential
        // backoff with jitter, surfaced as `.reconnecting(attempt:)`). With
        // `waitsForConnectivity = true` a connect to an unreachable relay never failed —
        // a WebSocket task's default resource timeout is seven days — so `receive()`
        // never threw, the backoff never ran, and the state sat on `.connecting`
        // indefinitely instead of reporting that rings cannot arrive. Fail fast and let
        // the backoff drive reconnection.
        config.waitsForConnectivity = false
        // `.default` shares `URLCache.shared`; relay traffic must never reach it (#1658).
        ResponseCachePolicy.harden(config)
        self.session = URLSession(configuration: config, delegate: pinningDelegate, delegateQueue: nil)
    }

    // MARK: - Relay URL

    /// The server's `global` pseudo-hub. It is not a hub the user belongs to, so it is
    /// never subscribed: hub events must be published to their own hub (#1013).
    static let globalPseudoHubId = "global"

    /// Resolve the relay endpoint advertised by `GET /api/config` (`wsRelayUrl`, e.g.
    /// `/ws`) against the hub's base URL.
    ///
    /// Only `wss://` is returned for remote hosts (`https` maps to `wss`). Cleartext
    /// `ws://` is allowed only for a loopback host — the same rule `APIService` applies
    /// to `http://` — because a loopback socket never crosses the network. Any other
    /// scheme, or a cleartext non-loopback endpoint, returns nil so a MITM-able relay
    /// is never used.
    static func relayURL(hubBaseURL: URL, advertised: String?) -> URL? {
        guard let advertised = advertised?.trimmingCharacters(in: .whitespacesAndNewlines),
              !advertised.isEmpty,
              let resolved = URL(string: advertised, relativeTo: hubBaseURL)?.absoluteURL,
              var components = URLComponents(url: resolved, resolvingAgainstBaseURL: false)
        else { return nil }

        switch components.scheme?.lowercased() {
        case "https", "wss":
            components.scheme = "wss"
        case "http", "ws":
            guard isLoopbackHost(components.host) else { return nil }
            components.scheme = "ws"
        default:
            return nil
        }
        return components.url
    }

    /// Whether the relay URL is acceptable to connect to (see `relayURL(hubBaseURL:advertised:)`).
    static func isAllowedRelayURL(_ url: URL) -> Bool {
        switch url.scheme?.lowercased() {
        case "wss", "https": return true
        case "ws": return isLoopbackHost(url.host)
        default: return false
        }
    }

    private static func isLoopbackHost(_ host: String?) -> Bool {
        guard let host = host?.lowercased() else { return false }
        return host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
    }

    // MARK: - Connect

    /// Connect to the relay at the given URL.
    /// Only `wss://`/`https://` (and `ws://` on a loopback host) are accepted; all
    /// others are rejected to prevent cleartext relay connections that would expose
    /// auth tokens.
    ///
    /// `serverPubkey` is the key the same server advertises (`GET /api/config`): what a
    /// remote wipe's signature is checked against.
    func connect(to url: URL, serverPubkey: String?) async {
        guard Self.isAllowedRelayURL(url) else { return }
        relayURL = url
        self.serverPubkey = serverPubkey
        isIntentionalDisconnect = false
        reconnectAttempt = 0
        await performConnect()
    }

    /// Subscribe to `kinds` on every hub the user is a member of — the hubs the server
    /// lists in its `authenticated` reply — now (if already authenticated) and after
    /// every reconnect.
    func subscribeToMemberHubs(kinds: [Int]) {
        memberHubKinds = kinds
        if authenticated {
            for hubId in memberHubIds {
                subscribe(hubId: hubId, kinds: kinds)
            }
        }
    }

    /// The app's hub list was (re)read. A hub on it that this socket does not yet know as a
    /// membership — one just created, or one an admin has just confirmed the user into — is
    /// subscribed on the open socket (#4299). The server re-checks membership before it
    /// admits one, so a listed hub the user is no member of stays unsubscribed.
    func syncMemberHubs(_ hubIds: [String]) {
        listedHubIds = Set(hubIds).subtracting([Self.globalPseudoHubId])
        subscribeToListedHubs()
    }

    private func subscribeToListedHubs() {
        guard authenticated, let kinds = memberHubKinds else { return }
        for hubId in listedHubIds.subtracting(memberHubIds).sorted() {
            sendSubscription(hubId: hubId, kinds: kinds)
        }
    }

    /// Subscribe to events for a hub. Safe to call before or after authentication —
    /// subscription messages are buffered and flushed after the auth handshake completes.
    func subscribe(hubId: String, kinds: [Int]) {
        desiredSubscriptions[hubId] = kinds
        if authenticated {
            sendSubscription(hubId: hubId, kinds: kinds)
            // A hub (or kind) not yet acknowledged takes the card back out of "receiving".
            refreshReadiness()
        } else {
            // Remove any stale entry for this hub then re-add
            pendingSubscriptions.removeAll { $0.hubId == hubId }
            pendingSubscriptions.append((hubId: hubId, kinds: kinds))
        }
    }

    private func performConnect() async {
        guard let url = relayURL else { return }

        webSocketTask?.cancel(with: .goingAway, reason: nil)
        receiveTask?.cancel()
        markUnauthenticated()

        connectionState = reconnectAttempt > 0
            ? .reconnecting(attempt: reconnectAttempt)
            : .connecting

        // URLSessionWebSocketTask requires ws:// or wss:// schemes. Convert https:// → wss://.
        // connect(to:) already rejects http:// and non-loopback ws://.
        let wsURL: URL
        if url.scheme == "https", var components = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            components.scheme = "wss"
            wsURL = components.url ?? url
        } else {
            wsURL = url
        }
        let task = session.webSocketTask(with: wsURL)
        webSocketTask = task
        task.resume()

        // Receive loop drives the entire auth + event pipeline
        receiveTask = Task { [weak self] in
            await self?.receiveLoop()
        }
    }

    // MARK: - Disconnect

    /// Gracefully disconnect from the relay, and forget what the connection was for: which
    /// relay, which server and which hubs. Only the end of an identity disconnects.
    func disconnect() {
        isIntentionalDisconnect = true
        reconnectTask?.cancel()
        receiveTask?.cancel()
        webSocketTask?.cancel(with: .normalClosure, reason: nil)
        webSocketTask = nil
        markUnauthenticated()
        relayURL = nil
        serverPubkey = nil
        memberHubIds = []
        desiredSubscriptions = [:]
        pendingSubscriptions = []
        memberHubKinds = nil
        listedHubIds = []
        eventKeyRefreshTask?.cancel()
        eventKeyRefreshTask = nil
        framesAwaitingKeys = []
        lastEventKeyRefresh = nil
        connectionState = .disconnected
    }

    // MARK: - Receive Loop

    private func receiveLoop() async {
        guard let task = webSocketTask else { return }

        while !Task.isCancelled {
            do {
                let message = try await task.receive()
                // A frame that arrives after this loop was cancelled belongs to a superseded
                // socket; its `authenticated`/`subscribed` must not be read as the new one's.
                if Task.isCancelled { return }
                let text: String
                switch message {
                case .string(let s): text = s
                case .data(let d):
                    guard let s = String(data: d, encoding: .utf8) else { continue }
                    text = s
                @unknown default: continue
                }
                handleServerMessage(text)
            } catch {
                if !Task.isCancelled {
                    await handleDisconnect(error: error)
                }
                return
            }
        }
    }

    // MARK: - Message Dispatch

    private func handleServerMessage(_ text: String) {
        guard let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["type"] as? String else { return }

        switch type {
        case "challenge":
            guard let nonce = obj["nonce"] as? String else { return }
            handleChallenge(nonce: nonce)

        case "authenticated":
            handleAuthenticated(serverHubs: obj["hubs"] as? [String] ?? [])

        case "event":
            guard
                let v = obj["v"] as? Int,
                let hubId = obj["hubId"] as? String,
                let kind = obj["kind"] as? Int,
                let payload = obj["payload"] as? String,
                let epoch = obj["epoch"] as? Int,
                let ts = obj["ts"] as? Int
            else { return }
            let msg = WsEventMessage(
                epoch: Double(epoch),
                hubID: hubId,
                kind: Double(kind),
                payload: payload,
                sig: obj["sig"] as? String ?? "",
                ts: Double(ts),
                type: .event,
                v: Double(v)
            )
            handleEvent(msg)

        case "subscribed":
            guard let hubId = obj["hubId"] as? String else { return }
            handleSubscribed(hubId: hubId, kinds: obj["kinds"] as? [Int] ?? [])

        case "unsubscribed":
            guard let hubId = obj["hubId"] as? String else { return }
            handleUnsubscribed(hubId: hubId, reason: obj["reason"] as? String)

        case "device:wipe":
            handleDeviceWipe(obj)

        case "pong":
            break

        case "error":
            if (obj["code"] as? String) == "auth_failed" {
                markUnauthenticated()
            }

        default:
            break
        }
    }

    // MARK: - Auth Handshake

    private func handleChallenge(nonce: String) {
        guard let pubkey = cryptoService.signingPubkeyHex else { return }

        let ts = Int(Date().timeIntervalSince1970 * 1000)
        // Signed message format: LABEL_WS_CHALLENGE:{pubkey}:{nonce}:{ts}
        let signedMessage = "\(CryptoLabels.LABEL_WS_CHALLENGE):\(pubkey):\(nonce):\(ts)"
        guard
            let msgData = signedMessage.data(using: .utf8),
            let sig = try? cryptoService.ed25519Sign(
                messageHex: msgData.map { String(format: "%02x", $0) }.joined()
            )
        else { return }
        authenticatedPubkey = pubkey

        let authPayload: [String: Any] = [
            "type": "auth",
            "pubkey": pubkey,
            "nonce": nonce,
            "ts": ts,
            "sig": sig,
        ]
        guard
            let authData = try? JSONSerialization.data(withJSONObject: authPayload),
            let authText = String(data: authData, encoding: .utf8),
            let task = webSocketTask
        else { return }

        Task {
            try? await task.send(.string(authText))
        }
    }

    private func handleAuthenticated(serverHubs: [String]) {
        authenticated = true
        reconnectAttempt = 0
        eventCount = 0
        // `.subscribing` until the server acknowledges each hub below; `refreshReadiness`
        // below settles it (straight to `.connected` for a user with no member hub).
        acknowledgedKinds = [:]
        memberHubIds = serverHubs.filter { $0 != Self.globalPseudoHubId }

        if let kinds = memberHubKinds {
            // The server rejects subscriptions to hubs the user is not a member of, so
            // drop any left over from a membership that has since ended.
            let members = Set(memberHubIds)
            desiredSubscriptions = desiredSubscriptions.filter { members.contains($0.key) }
            pendingSubscriptions.removeAll { !members.contains($0.hubId) }
            for hubId in memberHubIds where desiredSubscriptions[hubId] == nil {
                desiredSubscriptions[hubId] = kinds
            }
        }
        refreshReadiness()
        flushPendingSubscriptions()
        // Listed since the server read this connection's memberships.
        subscribeToListedHubs()
    }

    // MARK: - Remote Wipe (#4294)

    /// A remote wipe frame. It is a top-level relay frame signed by the server, never an
    /// ordinary hub event: a wipe is obeyed only once ``DeviceWipeVerifier`` accepts it.
    private func handleDeviceWipe(_ frame: [String: Any]) {
        guard let command = DeviceWipeVerifier.verify(
            frame: frame,
            devicePubkey: authenticatedPubkey,
            serverPubkey: serverPubkey,
            nowMs: Int64(Date().timeIntervalSince1970 * 1000),
            verifySignature: { [cryptoService] message, signature, pubkey in
                (try? cryptoService.ed25519Verify(messageHex: message, signatureHex: signature, pubkeyHex: pubkey)) ?? false
            }
        ) else {
            logger.error("Rejected a device:wipe frame that could not be verified")
            return
        }
        onDeviceWipe?(command)
    }

    // MARK: - Subscription Acknowledgements

    /// The server confirmed a subscription: from here an event published to `hubId` in any of
    /// `kinds` reaches this device. The server unions kinds per user and hub, so the
    /// acknowledged set accumulates.
    private func handleSubscribed(hubId: String, kinds: [Int]) {
        // A `subscribed` is only meaningful on an authenticated socket; the server sends
        // it in reply to a `subscribe` it accepted, which it does only after auth.
        guard authenticated else { return }
        // The server admits a subscription only for a member: a listed hub it admitted
        // is one this device now receives from.
        if let wanted = memberHubKinds, listedHubIds.contains(hubId), !memberHubIds.contains(hubId) {
            memberHubIds.append(hubId)
            desiredSubscriptions[hubId] = wanted
        }
        acknowledgedKinds[hubId, default: []].formUnion(kinds)
        refreshReadiness()
    }

    /// The server dropped a subscription. `membership_revoked` also ends the membership
    /// itself, so the hub stops being one this device is expected to receive from; any other
    /// reason leaves the hub a member the device is no longer receiving from.
    private func handleUnsubscribed(hubId: String, reason: String?) {
        acknowledgedKinds.removeValue(forKey: hubId)
        if reason == Self.membershipRevokedReason {
            memberHubIds.removeAll { $0 == hubId }
            desiredSubscriptions.removeValue(forKey: hubId)
            pendingSubscriptions.removeAll { $0.hubId == hubId }
            listedHubIds.remove(hubId)
        }
        refreshReadiness()
    }

    /// `ConnectionManager.evictMember`'s reason (apps/worker/lib/ws-manager.ts).
    private static let membershipRevokedReason = "membership_revoked"

    /// Recompute `connectionState` for an authenticated socket: `.connected` only when every
    /// member hub is acknowledged for the kinds requested, `.subscribing` otherwise.
    private func refreshReadiness() {
        guard authenticated else { return }
        connectionState = memberHubIds.allSatisfy(isReceiving(hubId:)) ? .connected : .subscribing
    }

    /// The socket is not authenticated: nothing is subscribed on it any more.
    private func markUnauthenticated() {
        authenticated = false
        authenticatedPubkey = nil
        acknowledgedKinds = [:]
    }

    // MARK: - Subscriptions

    private func flushPendingSubscriptions() {
        // Send buffered subscriptions accumulated before auth
        let pending = pendingSubscriptions
        pendingSubscriptions = []
        for sub in pending {
            sendSubscription(hubId: sub.hubId, kinds: sub.kinds)
        }
        // Re-subscribe to all known hubs on reconnect (pending may not have them all)
        for (hubId, kinds) in desiredSubscriptions {
            if !pending.contains(where: { $0.hubId == hubId }) {
                sendSubscription(hubId: hubId, kinds: kinds)
            }
        }
    }

    private func sendSubscription(hubId: String, kinds: [Int]) {
        send(["type": "subscribe", "hubId": hubId, "kinds": kinds])
    }

    private func send(_ message: [String: Any]) {
        guard
            let data = try? JSONSerialization.data(withJSONObject: message, options: [.sortedKeys]),
            let text = String(data: data, encoding: .utf8)
        else { return }
        #if DEBUG
        outboundMessageObserver?(text)
        #endif
        guard let task = webSocketTask else { return }
        Task { try? await task.send(.string(text)) }
    }

    // MARK: - Event Handling

    private func handleEvent(_ msg: WsEventMessage) {
        eventCount += 1
        switch open(msg.payload, epoch: Int(msg.epoch), hubId: msg.hubID, kind: Int(msg.kind)) {
        case .event(let attributed): emit(attributed)
        case .noKey: awaitKeys(msg)
        case .dropped: break
        }
    }

    // MARK: - Event Keys (#4298)

    /// Keep a frame no key opens, and ask for the keys: at once, or when the interval since
    /// the last request has passed. Frames arriving meanwhile wait for the same request.
    private func awaitKeys(_ msg: WsEventMessage) {
        guard refreshEventKeys != nil else { return }
        framesAwaitingKeys.append(msg)
        if framesAwaitingKeys.count > Self.maxFramesAwaitingKeys { framesAwaitingKeys.removeFirst() }
        guard eventKeyRefreshTask == nil else { return }
        let due = lastEventKeyRefresh.map { $0.advanced(by: eventKeyRefreshInterval) }
        eventKeyRefreshTask = Task { [weak self] in
            if let due { try? await Task.sleep(until: due, clock: .continuous) }
            await self?.refreshKeysAndOpenWaiting()
        }
    }

    private func refreshKeysAndOpenWaiting() async {
        guard !Task.isCancelled, let refreshEventKeys else { return }
        lastEventKeyRefresh = .now
        _ = await refreshEventKeys()
        // `disconnect()` cancels this task and has already dropped the frames.
        guard !Task.isCancelled else { return }
        let waiting = framesAwaitingKeys
        framesAwaitingKeys = []
        eventKeyRefreshTask = nil
        // Tried even after a failed request: another `/auth/me` may have stored the keys.
        // A frame that still has none is dropped.
        for msg in waiting {
            if case .event(let attributed) = open(msg.payload, epoch: Int(msg.epoch), hubId: msg.hubID, kind: Int(msg.kind)) {
                emit(attributed)
            }
        }
    }

    // MARK: - Decryption

    #if DEBUG
    /// Overridable decryption closure for unit testing.
    /// Receives (ciphertextHex, epoch) and returns plaintext JSON string, or nil on failure.
    var decryptionHandler: (String, Int) -> String? = { _, _ in nil }
    #endif

    /// What came of opening a frame.
    private enum OpenedFrame {
        case event(AttributedHubEvent)
        /// No key is held for the frame's hub and epoch.
        case noKey
        case dropped
    }

    /// Decrypt an event payload and return a typed attributed event.
    /// In DEBUG builds, `decryptionHandler` is tried first to allow test injection.
    internal func decryptPayload(_ payload: String, epoch: Int, hubId: String, kind: Int? = nil) -> AttributedHubEvent? {
        guard case .event(let attributed) = open(payload, epoch: epoch, hubId: hubId, kind: kind) else { return nil }
        return attributed
    }

    private func open(_ payload: String, epoch: Int, hubId: String, kind: Int?) -> OpenedFrame {
        var json: String?
        #if DEBUG
        json = decryptionHandler(payload, epoch)
        #endif
        if json == nil, let kind {
            do {
                json = try cryptoService.openServerEvent(hubId: hubId, kind: kind, epoch: epoch, payloadHex: payload)
            } catch CryptoError.NoEventKey {
                return .noKey
            } catch {
                return .dropped
            }
        }
        guard let json else { return .dropped }
        if kind == Self.kindHubIncident {
            guard Self.isIncidentDoorbell(json) else {
                logger.warning("Dropped a hub incident event that does not match its schema")
                return .dropped
            }
            return .event(AttributedHubEvent(hubId: hubId, event: .hubIncident))
        }
        if kind == Self.kindHubKeys {
            guard Self.isHubKeysDoorbell(json) else {
                logger.warning("Dropped a hub keys event that does not match its schema")
                return .dropped
            }
            return .event(AttributedHubEvent(hubId: hubId, event: .hubKeys))
        }
        guard let attributed = Self.parseHubEvent(json, hubId: hubId) else { return .dropped }
        return .event(attributed)
    }

    /// `KIND_HUB_INCIDENT` (packages/shared/event-kinds.ts).
    static let kindHubIncident = 1050

    /// `KIND_HUB_KEYS` (packages/shared/event-kinds.ts): a hub's chain or grants changed (#2961).
    static let kindHubKeys = 1060

    /// Strict check of the hub-keys doorbell: exactly `{change}` (the server's `.strict()`
    /// schema). Anything more is a contract break and is dropped.
    static func isHubKeysDoorbell(_ json: String) -> Bool {
        guard
            let data = json.data(using: .utf8),
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            Set(obj.keys) == ["change"]
        else { return false }
        return (try? JSONDecoder().decode(HubKeysRelayEvent.self, from: data)) != nil
    }

    /// Strict check of the doorbell's shape: exactly `{incidentId, state}` (the server's
    /// `.strict()` schema). Anything more is a contract break and is dropped, never shown.
    static func isIncidentDoorbell(_ json: String) -> Bool {
        guard
            let data = json.data(using: .utf8),
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            Set(obj.keys) == ["incidentId", "state"]
        else { return false }
        return (try? JSONDecoder().decode(HubIncidentRelayEvent.self, from: data)) != nil
    }

    /// Decode decrypted event content. The `type` decides the event; `callId` and `status`
    /// are kept when present, because a call event's payload is what the dashboard acts on
    /// (a call that ended is shown as ended from the event alone, #2283).
    nonisolated static func parseHubEvent(_ json: String, hubId: String) -> AttributedHubEvent? {
        guard
            let data = json.data(using: .utf8),
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let type = obj["type"] as? String
        else { return nil }
        return AttributedHubEvent(
            hubId: hubId,
            event: HubEventType(rawValue: type) ?? .unknown,
            callId: obj["callId"] as? String,
            callStatus: (obj["status"] as? String).flatMap(CallRecordStatus.init(rawValue:))
        )
    }

    // MARK: - Emission

    private func emit(_ attributed: AttributedHubEvent) {
        typedContinuationsLock.lock()
        let active = Array(typedContinuations.values)
        typedContinuationsLock.unlock()
        for continuation in active {
            continuation.yield(attributed)
        }
    }

    // MARK: - Reconnection

    private func handleDisconnect(error: Error?) async {
        guard !isIntentionalDisconnect else {
            connectionState = .disconnected
            return
        }

        markUnauthenticated()
        reconnectAttempt += 1

        connectionState = .reconnecting(attempt: reconnectAttempt)

        // Never give up while the disconnect was not intentional: the relay is how a
        // ring reaches an on-shift volunteer. Back off exponentially for the first
        // `exponentialBackoffAttempts`, then keep trying at `maxReconnectDelay`. (This used to
        // stop for good after ten attempts — about five minutes — which was only
        // survivable while URLSession waited for connectivity on our behalf; now that
        // a connect fails fast, a phone offline for longer would never reconnect.)
        let exponent = Double(min(reconnectAttempt, exponentialBackoffAttempts) - 1)
        let delay = min(
            baseReconnectDelay * pow(2.0, exponent),
            maxReconnectDelay
        )
        let jitter = Double.random(in: 0...(delay * 0.3))

        reconnectTask = Task {
            try? await Task.sleep(for: .seconds(delay + jitter))
            guard !Task.isCancelled, !isIntentionalDisconnect else { return }
            // Re-queue all known subscriptions as pending before reconnect
            pendingSubscriptions = desiredSubscriptions.map { (hubId: $0.key, kinds: $0.value) }
            await performConnect()
        }
    }

    // MARK: - Test Support

    #if DEBUG
    /// Inject a typed event directly into the attributed stream for unit testing.
    internal func emitAttributedEvent(hubId: String, eventType: HubEventType) {
        emit(AttributedHubEvent(hubId: hubId, event: eventType))
    }

    /// How many consumers are subscribed to `attributedEvents`, so a test can wait for a
    /// listener to subscribe before emitting (an event with no subscriber is dropped).
    internal var attributedListenerCountForTesting: Int {
        typedContinuationsLock.lock()
        defer { typedContinuationsLock.unlock() }
        return typedContinuations.count
    }

    /// Inject decrypted event content through the real parser, for unit testing.
    internal func emitDecryptedEventForTesting(hubId: String, json: String) {
        if let attributed = Self.parseHubEvent(json, hubId: hubId) { emit(attributed) }
    }

    /// Observes every client→server message as it is sent, for unit testing.
    var outboundMessageObserver: ((String) -> Void)?

    /// Feed a raw server message through the real dispatch path, for unit testing.
    internal func receiveServerMessageForTesting(_ text: String) {
        handleServerMessage(text)
    }
    #endif
}
