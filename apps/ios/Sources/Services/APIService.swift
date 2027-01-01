import Foundation
import os

// MARK: - APIError

enum APIError: LocalizedError {
    case invalidURL(String)
    case noBaseURL
    case insecureConnection(String)
    /// The server answered with a non-2xx status. `body` is kept for callers that
    /// branch on it; it is never rendered or logged, because a refusal body can carry
    /// server internals (required permission names, a development-only `debug` field).
    case requestFailed(statusCode: Int, body: String)
    case networkError(Error)
    case decodingError(Error)
    case authTokenCreationFailed(Error)
    /// A hub-owned resource was asked for with no hub active (`activeHubPath(_:)`).
    case noActiveHub

    /// What a volunteer is shown. Everything here is a localized sentence — never an
    /// HTTP status line, a response body or a decoder path (#2207).
    var errorDescription: String? {
        switch self {
        case .noBaseURL:
            return NSLocalizedString("error_no_hub_url", comment: "No hub URL configured")
        case .noActiveHub:
            return NSLocalizedString("error_no_hub_selected", comment: "No hub selected")
        case .insecureConnection(let reason):
            return reason
        case .requestFailed(let code, _):
            return NSLocalizedString(Self.messageKey(forStatus: code), comment: "Why the server refused the request")
        case .networkError:
            return NSLocalizedString(Self.messageKey(forStatus: 0), comment: "Server unreachable")
        case .invalidURL, .decodingError, .authTokenCreationFailed:
            return NSLocalizedString("error_boundary_title", comment: "Something went wrong")
        }
    }

    /// The `Localizable.strings` key explaining a refused request.
    ///
    /// 401 is the device not being known to the hub yet (a fresh identity before an
    /// admin adds it), not the volunteer being offline. 408, 429, 5xx and "no response"
    /// (0) all mean try again shortly. Any other 4xx is a request this client got wrong
    /// and has no better user-facing sentence than the generic one.
    static func messageKey(forStatus status: Int) -> String {
        switch status {
        case 401: return "errors_device_not_registered"
        case 403: return "errors_forbidden"
        case 404: return "errors_not_found"
        case 0, 408, 429, 500...599: return "errors_server_unavailable"
        default: return "error_boundary_title"
        }
    }

    /// Whether a replayed write answered with this status can never succeed on a later
    /// attempt: a 4xx the server gave for this exact request. 401 (the device may be
    /// registered by the next replay), 408 and 429 (transient) and 426 (the app may be
    /// updated by then) are retried. 409 is a refusal like any other (#4297): the record
    /// changed under the write, so it was not applied. The same set as on Android.
    static func isPermanentRefusal(status: Int) -> Bool {
        (400..<500).contains(status) && ![401, 408, 426, 429].contains(status)
    }

    /// Whether `error` means there is no hub to browse: none is configured, or none is
    /// active. A hub's list is then empty — there is nothing to load, which is not a
    /// failure to load it (#2405). Actions still report `errorDescription`: a write with
    /// nowhere to go did fail.
    static func isNoHub(_ error: Error) -> Bool {
        switch error as? APIError {
        case .noBaseURL, .noActiveHub: return true
        default: return false
        }
    }
}

extension APIError: CustomDebugStringConvertible {
    /// For logs and debugger output only — carries the diagnostic detail
    /// `errorDescription` deliberately withholds from the volunteer, except the body.
    var debugDescription: String {
        switch self {
        case .invalidURL(let url): return "Invalid URL: \(url)"
        case .noBaseURL: return "No base URL"
        case .insecureConnection(let reason): return reason
        case .requestFailed(let code, _): return "HTTP \(code)"
        case .networkError(let error): return "Network error: \(error.localizedDescription)"
        case .decodingError(let error): return "Decoding error: \(Self.describe(decoding: error))"
        case .authTokenCreationFailed(let error): return "Auth token creation failed: \(error.localizedDescription)"
        case .noActiveHub: return "No active hub for a hub-owned resource"
        }
    }
}

/// Dates on the wire.
///
/// Every `z.iso.datetime()` in `packages/protocol/schemas/` is generated as a Swift
/// `Date`, and a `Date` decodes and encodes as a `Double` of seconds unless the coder
/// is told otherwise. The server speaks ISO-8601 strings (`2026-10-23T07:08:27.123Z`,
/// what JavaScript's `toISOString()` emits). With the default strategy a single
/// populated `createdAt` on an entity-type field made the whole `entity-types`
/// response fail with "expected Double but found a string", which took the Cases
/// screen down with it. Both directions therefore go through these strategies.
enum WireDate {
    /// Parses an ISO-8601 date-time with or without fractional seconds.
    static func parse(_ string: String) -> Date? {
        let withFraction = ISO8601DateFormatter()
        withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = withFraction.date(from: string) { return date }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: string)
    }

    /// Millisecond-precision UTC, the shape `Date.prototype.toISOString` produces.
    static func format(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }
}

extension JSONDecoder.DateDecodingStrategy {
    static let wireISO8601 = JSONDecoder.DateDecodingStrategy.custom { decoder in
        let container = try decoder.singleValueContainer()
        let string = try container.decode(String.self)
        guard let date = WireDate.parse(string) else {
            throw DecodingError.dataCorruptedError(
                in: container, debugDescription: "Expected an ISO-8601 date-time, got '\(string)'"
            )
        }
        return date
    }
}

extension JSONEncoder.DateEncodingStrategy {
    static let wireISO8601 = JSONEncoder.DateEncodingStrategy.custom { date, encoder in
        var container = encoder.singleValueContainer()
        try container.encode(WireDate.format(date))
    }
}

extension APIError {
    /// The `code` an error body names (`errorResponseSchema.code`), or nil when it names
    /// none. A status is not one thing: a 409 is a lost race, or a refusal that retrying
    /// cannot change. Android's `ApiException.errorCode`.
    static func errorCode(body: String) -> String? {
        guard let data = body.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return nil }
        return object["code"] as? String
    }

    /// A chain append lost its compare-and-set to another writer (409 `chain_head_moved`):
    /// re-read, re-sign, try again. Every other 409 is a refusal on the write's merits —
    /// `chain_last_admin`, a shredded hub — that repeating cannot change. Android's
    /// `ApiException.isChainHeadMoved`.
    static func isChainHeadMoved(status: Int, body: String) -> Bool {
        status == 409 && errorCode(body: body) == HubChainConflictResponseCode.chainHeadMoved.rawValue
    }
}

extension APIError {
    /// A `DecodingError`'s `localizedDescription` is "The data couldn't be read
    /// because it isn't in the correct format" for every case, which names neither
    /// the field nor the type that failed. The coding path and the case are what
    /// make a wire-shape mismatch diagnosable from a log, so render those.
    static func describe(decoding error: Error) -> String {
        guard let decoding = error as? DecodingError else { return error.localizedDescription }
        func path(_ context: DecodingError.Context) -> String {
            let joined = context.codingPath.map { $0.intValue.map { "[\($0)]" } ?? ".\($0.stringValue)" }.joined()
            return joined.isEmpty ? "<root>" : joined
        }
        switch decoding {
        case .keyNotFound(let key, let context):
            return "missing key '\(key.stringValue)' at \(path(context))"
        case .valueNotFound(let type, let context):
            return "null/absent \(type) at \(path(context))"
        case .typeMismatch(let type, let context):
            return "expected \(type) at \(path(context)): \(context.debugDescription)"
        case .dataCorrupted(let context):
            return "corrupted data at \(path(context)): \(context.debugDescription)"
        @unknown default:
            return error.localizedDescription
        }
    }
}

// MARK: - Version Status

/// Result of comparing the client's API version against the server's config.
enum VersionStatus: Equatable {
    /// Client is up-to-date with the server.
    case upToDate
    /// A newer version is available but not required.
    case updateAvailable(latestVersion: Int)
    /// Client is too old and must update before continuing.
    case forceUpdate(minVersion: Int)
    /// Version check could not be performed (network error, etc.).
    case unknown
}

// MARK: - App Config Response

/// Response from `GET /api/config` — only the fields the client reads before login:
/// version compatibility, the relay endpoint and the server's signing key.
struct AppConfig: Decodable {
    let hotlineName: String
    let apiVersion: Int
    let minApiVersion: Int
    /// WebSocket relay endpoint advertised by the server (currently the path `/ws`).
    /// May be a path relative to the hub URL or an absolute URL. `nil` when the server
    /// has no relay configured.
    let wsRelayUrl: String?
    /// The server's Ed25519 public key (hex), which its remote wipes are signed with. `nil`
    /// when the server has no signing key configured: no remote wipe can be verified then.
    let serverPubkey: String?
}

// MARK: - Recovery Group Response Types
// Recovery group/session responses decode to the generated types from
// packages/protocol/schemas/recovery-group.ts: `RecoveryGroupInfo`,
// `RecoveryInitiateResponse`, `RecoverySessionStatusResponse`,
// `RecoveryContributeResponse`, `EmergencyOverride`, `Contribution`.
// `RecoverySessionStatusResponse` gains `Identifiable` below for list UI.

extension RecoverySessionStatusResponse: Identifiable {
    public var id: String { sessionID }
}

struct RecoveryVerifyResponse: Decodable {
    let ok: Bool
    let expiresAt: String
}

// ShareHolderLiveness is now provided by protocol codegen (Types.swift)

struct ShareEnvelopeResponse: Decodable {
    let shareEnvelope: String
    let shareCommitment: String?
}

struct OkResponse: Decodable {
    let ok: Bool
}

// MARK: - APIService

/// URLSession-based REST client for the Llamenos hub API. Injects CryptoService to
/// generate Ed25519 auth tokens for each request. The auth token is sent as a Bearer
/// header containing a JSON object with pubkey, timestamp, and Ed25519 signature.
final class APIService: @unchecked Sendable {
    /// The API version this client is compiled against.
    /// Must match the server's `CURRENT_API_VERSION` in `apps/worker/lib/api-versions.ts`.
    static let apiVersion: Int = 1
    private(set) var baseURL: URL?
    private let cryptoService: CryptoService
    private let hubContext: HubContext
    /// The hub-chain gate every hub-content seal passes (#2963), set by AppState.
    weak var hubChain: HubChainService?
    /// Every request a screen awaits goes through this session. It fails fast (#1915).
    private let session: URLSession
    /// Background bootstrap only — `fetchAppConfig`, whose callers retry or degrade
    /// silently and drive no loading state. See `init` for why it waits.
    private let bootstrapSession: URLSession
    private let encoder: JSONEncoder

    /// Encoder for generated protocol types.
    ///
    /// `encoder` applies `.convertToSnakeCase`, which rewrites a type's own
    /// `CodingKeys` on the way out — a generated `PromoteBanBody` whose key is
    /// `banId` goes on the wire as `ban_id`. No input schema under
    /// `packages/protocol/schemas/` accepts a snake_case key, so a body encoded
    /// that way is rejected (or silently emptied) by the route validator. Types
    /// generated from those schemas must therefore be encoded with their own
    /// coding keys and no renaming strategy.
    private let wireEncoder = APIService.makeWireEncoder()
    private let decoder: JSONDecoder

    /// Request timing, for reading what the app was doing when a UI test stalls (#2283):
    /// CI captures this subsystem from the simulator and uploads it with each shard.
    private static let requestLog = Logger(subsystem: "org.llamenos.hotline", category: "HTTP")

    /// Every request goes through here. DEBUG builds (the simulator, the UI-test build)
    /// log method, path, status and elapsed time; a release build logs nothing, so a
    /// seized phone's log holds no record of which hub, call or note it touched and when.
    /// The query string is never logged.
    ///
    /// Each server answer to a signed request is reported to `accessMonitor`, which
    /// notices when the server stops accepting this device (#3945).
    ///
    /// `identity` is the session the request began with. A signed request always passes it: an
    /// answer that lands after the identity was removed must not be recorded for it. Nil only for
    /// a request that carries no signature. No default, so each caller says which it is.
    private func data(
        for request: URLRequest, on session: URLSession, identity: Int?
    ) async throws -> (Data, URLResponse) {
        #if DEBUG
        let label = "\(request.httpMethod ?? "GET") \(request.url?.path ?? "?")"
        let started = ContinuousClock.now
        Self.requestLog.debug("-> \(label, privacy: .public)")
        let result: (Data, URLResponse)
        do {
            result = try await session.data(for: request)
            let status = (result.1 as? HTTPURLResponse)?.statusCode ?? 0
            Self.requestLog.debug("<- \(label, privacy: .public) \(status, privacy: .public) after \(ContinuousClock.now - started, privacy: .public)")
        } catch {
            Self.requestLog.debug("x  \(label, privacy: .public) after \(ContinuousClock.now - started, privacy: .public): \(error.localizedDescription, privacy: .public)")
            throw error
        }
        #else
        let result = try await session.data(for: request)
        #endif
        if let accessMonitor,
           let status = (result.1 as? HTTPURLResponse)?.statusCode,
           let signer = DeviceAccessMonitor.signer(of: request) {
            accessMonitor.record(status: status, signer: signer, path: request.url?.path ?? "") {
                identity == nil || identity == identitySession
            }
        }
        return result
    }

    /// Notices a device the server stops accepting (#3945). Set by AppState.
    var accessMonitor: DeviceAccessMonitor?

    /// Offline write queue. Set by AppState after initialization.
    /// When a write request fails with a network error, the operation is
    /// automatically enqueued for replay when connectivity is restored.
    var offlineQueue: OfflineQueue?

    // What the offline queue needs of the identity its requests are signed with (#4296).

    /// The identity signed in on this device. Kept while locked, and after a logout until the
    /// next identity is unlocked.
    var signingIdentity: String? { cryptoService.signingPubkeyHex }
    /// Whether a request made now would be signed: the device keys are in memory.
    var canSign: Bool { cryptoService.isUnlocked }
    func sealOfflineQueue(_ plaintext: Data) throws -> Data { try cryptoService.sealOfflineQueue(plaintext) }
    func openOfflineQueue(_ sealed: Data) throws -> Data { try cryptoService.openOfflineQueue(sealed) }

    /// Queue a write that failed on the network, unless the identity it was sent for has been
    /// removed since: queued then, the next identity would replay it (#4295). On the main
    /// actor, where a removal runs, so neither can happen half-way through the other.
    /// `session` is the one the request began in, and `author` whoever it was signed as, which
    /// is read later: an identity that replaced the first in between must not get its write.
    @MainActor
    private func queueOffline(path: String, method: String, body: Data?, author: QueueAuthor?, session: Int) {
        guard session == identitySession else { return }
        offlineQueue?.enqueue(
            path: path, method: method.uppercased(),
            body: body.flatMap { String(data: $0, encoding: .utf8) }, author: author
        )
    }

    /// Certificate pinning delegate (H14). Retained by the URLSession.
    private let pinningDelegate = CertificatePinningDelegate()

    /// - Parameter sessionConfiguration: base configuration for the pinned URLSession.
    ///   Tests pass one carrying a stub `URLProtocol`; production uses `.default`.
    init(
        cryptoService: CryptoService,
        hubContext: HubContext,
        sessionConfiguration: URLSessionConfiguration = .default
    ) {
        self.cryptoService = cryptoService
        self.hubContext = hubContext
        let config = sessionConfiguration
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 60
        // #1915: never wait for connectivity on the request path. With
        // `waitsForConnectivity = true` a refused or unroutable connection is not an
        // error — the task parks until the 60s resource timeout, so every screen sat on
        // its spinner for a full minute before an unreachable hub was reported (Shifts
        // showed "Loading schedule..." for 60.12s against a closed port).
        //
        // Reads must fail fast so the screen can say so. Writes lose nothing either:
        // `request` hands a write that fails on the network to `OfflineQueue`, which
        // persists it and replays it when NWPathMonitor reports the path satisfied.
        // Waiting inside URLSession only delayed that hand-off by up to a minute while
        // the Send/Save button spun.
        config.waitsForConnectivity = false
        // Hub API responses carry E2EE envelopes, hub rosters and call history. None of
        // it may be written to a response cache, where it would outlive logout (#1658).
        ResponseCachePolicy.harden(config)

        // `GET /api/config` is the one call nothing on screen waits for: its callers are
        // relay bootstrap (`AppState.resolveRelayURL`, five tries with a 15s total
        // backoff, then no relay until the next unlock) and the version check (degrades
        // to `.unknown`). Waiting for connectivity there is what lets a device that is
        // unlocked while offline still find its relay once the network returns, so that
        // path keeps it. A copy, so a stub `URLProtocol` in tests reaches both sessions.
        let bootstrapConfig = (config.copy() as? URLSessionConfiguration) ?? config
        bootstrapConfig.waitsForConnectivity = true
        ResponseCachePolicy.harden(bootstrapConfig)

        // H14: Use certificate pinning delegate for all API requests
        self.session = URLSession(configuration: config, delegate: pinningDelegate, delegateQueue: nil)
        self.bootstrapSession = URLSession(configuration: bootstrapConfig, delegate: pinningDelegate, delegateQueue: nil)

        // The wire protocol is camelCase end to end: every input schema under
        // `packages/protocol/schemas/` declares camelCase fields, and the generated
        // Swift types in `packages/protocol/generated/swift/Types.swift` already carry
        // the matching `CodingKeys`. So this encoder applies NO key conversion.
        //
        // #1633: it used to set `.convertToSnakeCase`, which rewrites a type's own
        // `CodingKeys` — `UpdateContactBody.hubID = "hubId"` shipped as `hub_id`,
        // `encryptedPII` as `encrypted_pii` — and, because `body:` wraps the body in
        // `AnyEncodable` and so hides its type from Foundation, the keys of a
        // top-level `Dictionary` body as well.
        //
        // No schema accepts those, and because the schemas are not `strict()` an
        // unknown key is *ignored* rather than rejected: a required field 400'd, but an
        // OPTIONAL one was silently dropped. On the all-optional `.partial()` update
        // bodies (`PATCH /api/directory/:id`, `PATCH /api/records/:id`) that meant
        // every key — ciphertext and HPKE envelopes included — was discarded, the
        // request validated against `{}`, the row was left untouched, and the client
        // was told it had saved.
        //
        // `APIServiceWireFormatTests` pins the bytes this encoder produces, and
        // `testWhichKeysAKeyStrategyActuallyReaches` pins exactly which keys a strategy
        // would reach, so neither the fix nor its blast radius rests on inference.
        //
        // Do not reintroduce a key strategy here. An endpoint that genuinely wants a
        // different wire shape gets its own encoder at its own call site (see
        // `SecurityEventService.uploadBatch`, the one snake_case endpoint we have).
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .wireISO8601
        self.encoder = encoder

        self.decoder = Self.makeResponseDecoder()
    }

    /// The decoder every response body is read through. A factory rather than an inline
    /// construction, and exposed (internal), so `APIServiceResponseDecodingTests` and
    /// `SipTokenResponseDecodingTests` can decode recorded server payloads through the
    /// PRODUCTION decoder. A response test that builds its own decoder proves only that
    /// the test is self-consistent — and self-consistent tests are precisely what let
    /// #1659 and #1633 ship.
    ///
    /// `.convertFromSnakeCase` is retained deliberately and is a no-op for the
    /// camelCase the server actually sends: Foundation leaves a key with no underscore
    /// alone (`components.count == 1` → returned verbatim). It is kept only so a
    /// genuinely snake_case payload would still decode, and it is *not* a licence for a
    /// response model to disagree with its schema — it cannot bridge
    /// `readerEnvelopes` → `recipientEnvelopes`, which is exactly how #1633's
    /// response-side defect survived, and it cannot change a field's DEPTH, which is
    /// how #1659's survived (`testTheSnakeCaseStrategyCannotFlattenANestedResponse`).
    static func makeResponseDecoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        decoder.dateDecodingStrategy = .wireISO8601
        return decoder
    }

    /// The encoder for generated protocol types: their own `CodingKeys`, no key
    /// renaming, and ISO-8601 dates. Exposed (internal) so wire-format tests pin the
    /// bytes the production encoder produces.
    static func makeWireEncoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .wireISO8601
        return encoder
    }

    /// A `URLSession` created with a delegate is retained by the system until it is
    /// invalidated — `URLSession` holds a strong reference to its delegate and to itself
    /// for the lifetime of the session. So an `APIService` that goes out of scope without
    /// this leaves its session, its `CertificatePinningDelegate` and its operation queue
    /// alive for the rest of the process. `finishTasksAndInvalidate` rather than
    /// `invalidateAndCancel` so a request already in flight still completes.
    deinit {
        session.finishTasksAndInvalidate()
        bootstrapSession.finishTasksAndInvalidate()
    }

    /// Set or update the hub base URL, or clear it once the identity that used it is gone:
    /// with none, every request fails before it is sent.
    func configure(baseURL: URL?) {
        if baseURL == nil { identitySessionLock.withLock { identitySessionCount += 1 } }
        self.baseURL = baseURL
    }

    /// Counts removed identities. A request keeps the value it began with; neither the signing
    /// key, which a lock keeps in memory, nor the hub, which the next identity may share, tells
    /// it that the identity has gone.
    private var identitySession: Int { identitySessionLock.withLock { identitySessionCount } }
    private var identitySessionCount = 0
    private let identitySessionLock = NSLock()

    /// Set the base URL from a string, validating it first.
    /// H6: Rejects http:// URLs — only HTTPS is allowed for hub connections.
    /// Exception: localhost/127.0.0.1 are allowed over HTTP for local development.
    /// Auto-prepends https:// if no scheme is specified.
    func configure(hubURLString: String) throws {
        var urlString = hubURLString.trimmingCharacters(in: .whitespacesAndNewlines)

        // The host decides this, not a substring: "http://evil.example/localhost" is not local.
        let hasScheme = urlString.lowercased().hasPrefix("http://") || urlString.lowercased().hasPrefix("https://")
        let host = URLComponents(string: hasScheme ? urlString : "https://\(urlString)")?.host?.lowercased()
        let isLocalhost = host == "localhost" || host == "127.0.0.1"

        // H6: Reject insecure HTTP connections (except localhost)
        if urlString.lowercased().hasPrefix("http://"), !isLocalhost {
            throw APIError.insecureConnection(
                NSLocalizedString(
                    "error_http_not_allowed",
                    comment: "HTTP connections are not allowed. Use HTTPS for secure communication."
                )
            )
        }

        // Auto-prepend scheme if none specified
        if !urlString.hasPrefix("http://"), !urlString.hasPrefix("https://") {
            urlString = isLocalhost ? "http://\(urlString)" : "https://\(urlString)"
        }

        // Strip trailing slash
        if urlString.hasSuffix("/") {
            urlString = String(urlString.dropLast())
        }
        guard let url = URL(string: urlString) else {
            throw APIError.invalidURL(hubURLString)
        }
        self.baseURL = url
    }

    /// Resolve an API `path` against the hub URL, and the path its auth token signs.
    ///
    /// Callers pass paths that may carry a query ("/api/notes?page=1&limit=20").
    /// `URL.appendingPathComponent` percent-encodes that "?" into the path, so such a
    /// request went to `/api/notes%3Fpage=1&limit=20` — and the server verifies the
    /// Ed25519 token against the URL's path alone (`url.pathname`,
    /// apps/worker/lib/auth.ts), never its query. Every iOS request with a query
    /// string failed with 401: the notes list, cases, contacts, reports, events,
    /// call history, audit log, security events. The query now goes into the URL's
    /// query component and the token signs the path without it.
    static func resolve(path: String, against baseURL: URL) throws -> (url: URL, signedPath: String) {
        let parts = path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let pathOnly = String(parts[0])
        guard var components = URLComponents(
            url: baseURL.appendingPathComponent(pathOnly),
            resolvingAgainstBaseURL: false
        ) else {
            throw APIError.invalidURL(path)
        }
        if parts.count == 2 {
            components.query = String(parts[1])
        }
        guard let url = components.url else { throw APIError.invalidURL(path) }
        return (url, pathOnly)
    }

    /// The hub being browsed, or nil when none is selected. For request BODIES
    /// that name a hub on an unscoped route (`POST /api/invites`); paths are
    /// scoped with `hp(_:)` instead.
    var activeHubId: String? { hubContext.activeHubId }

    /// Scope an `/api/...` path to the active hub (`/api/hubs/{activeHubId}/...`).
    /// Falls back to the bare path if no hub is selected.
    ///
    /// Use this only for browsing the active hub. Anything that belongs to a specific
    /// hub — a call ringing on hub B while hub A is active — must use
    /// `hubPath(_:_:)` with that hub's ID (multi-hub routing axiom).
    func hp(_ path: String) -> String {
        guard let hubId = hubContext.activeHubId else { return path }
        return Self.hubPath(hubId, path)
    }

    /// Scope an `/api/...` path to the active hub, for a resource that belongs to a hub
    /// and has NO unscoped route: notes, reports, contacts and the audit log (#2395).
    ///
    /// Unlike `hp(_:)` it never falls back to the bare path — the server refuses that
    /// path, and a request with no hub in it would be a request for every hub's rows.
    ///
    /// With no hub active it throws why. "No hub" (`APIError.noActiveHub`) is an empty
    /// list; but when the session could not fetch its hub list, nil does not mean the
    /// user belongs to no hub — it means the hub could not be asked, and that failure is
    /// what the screen must report, not an empty schedule (#2478).
    /// The hub being browsed, or the error that says why there is none.
    func activeHubIdOrThrow() throws -> String {
        guard let hubId = hubContext.activeHubId else {
            throw hubContext.membershipFailure ?? APIError.noActiveHub
        }
        return hubId
    }

    func activeHubPath(_ path: String) throws -> String {
        guard let hubId = hubContext.activeHubId else {
            throw hubContext.membershipFailure ?? APIError.noActiveHub
        }
        return Self.hubPath(hubId, path)
    }

    /// Scope an `/api/...` path to the given hub.
    ///
    /// The server mounts hub-scoped routes at `/api/hubs/:hubId/...`, so
    /// `/api/calls/active` becomes `/api/hubs/{hubId}/calls/active`.
    static func hubPath(_ hubId: String, _ path: String) -> String {
        let apiPrefix = "/api"
        let rest = path.hasPrefix(apiPrefix + "/") ? String(path.dropFirst(apiPrefix.count)) : path
        return "\(apiPrefix)/hubs/\(hubId)\(rest)"
    }

    /// Test whether the hub URL is reachable. Returns true if the server responds.
    func validateConnection() async -> Bool {
        guard let baseURL else { return false }
        let healthURL = baseURL.appendingPathComponent("/api/health")
        var request = URLRequest(url: healthURL, timeoutInterval: 5)
        request.httpMethod = "GET"
        do {
            let (_, response) = try await self.data(for: request, on: session, identity: nil)
            if let httpResponse = response as? HTTPURLResponse {
                return (200...499).contains(httpResponse.statusCode)
            }
            return false
        } catch {
            return false
        }
    }

    /// Perform an authenticated API request.
    ///
    /// - Parameters:
    ///   - method: HTTP method (GET, POST, PUT, DELETE, PATCH).
    ///   - path: API path relative to the base URL (e.g., "/api/identity/me").
    ///   - body: Optional Encodable body for POST/PUT/PATCH requests.
    /// - Returns: Decoded response of type T.
    func request<T: Decodable>(
        method: String,
        path: String,
        body: (any Encodable)? = nil
    ) async throws -> T {
        let identity = identitySession
        guard let baseURL else { throw APIError.noBaseURL }

        let target = try Self.resolve(path: path, against: baseURL)
        var urlRequest = URLRequest(url: target.url)
        urlRequest.httpMethod = method.uppercased()

        // Whose write this is, read before it is signed: by the time it fails, the user may have
        // logged out or another identity may have signed in, and it must not be queued for them.
        let queueable = OfflineQueue.isQueueable(path: path, method: method)
        var author: QueueAuthor?
        if queueable { author = await offlineQueue?.author() }

        // Attach Ed25519 auth token as Bearer header
        if cryptoService.isUnlocked {
            do {
                let token = try cryptoService.createAuthToken(method: method.uppercased(), path: target.signedPath)
                let nonceField = token.nonce.map { ",\"nonce\":\"\($0)\"" } ?? ""
                let authJSON = """
                {"pubkey":"\(token.pubkey)","timestamp":\(token.timestamp),"token":"\(token.token)"\(nonceField)}
                """
                urlRequest.setValue("Bearer \(authJSON)", forHTTPHeaderField: "Authorization")
            } catch {
                throw APIError.authTokenCreationFailed(error)
            }
        }

        // Encode body
        if let body {
            urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
            urlRequest.httpBody = try encoder.encode(AnyEncodable(body))
        }

        urlRequest.setValue("application/json", forHTTPHeaderField: "Accept")

        // Execute request
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await self.data(for: urlRequest, on: session, identity: identity)
        } catch {
            // On network error for write operations, enqueue for offline replay — never one on a
            // never-queue list (identity, real-time, irreversible), which fails here and now.
            if queueable {
                await queueOffline(path: path, method: method, body: urlRequest.httpBody, author: author, session: identity)
            }
            throw APIError.networkError(error)
        }
        // An answer to an identity that has been removed since is nobody's: whoever asked would
        // store it for the next one (#4295).
        guard identity == identitySession else { throw CancellationError() }

        guard let httpResponse = response as? HTTPURLResponse else {
            throw APIError.requestFailed(statusCode: 0, body: "Non-HTTP response")
        }

        guard (200...299).contains(httpResponse.statusCode) else {
            let bodyString = String(data: data, encoding: .utf8) ?? "<binary>"
            throw APIError.requestFailed(statusCode: httpResponse.statusCode, body: bodyString)
        }

        // Handle empty 204 responses
        if httpResponse.statusCode == 204 || data.isEmpty {
            if let empty = EmptyResponse() as? T {
                return empty
            }
        }

        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw APIError.decodingError(error)
        }
    }

    /// Perform an authenticated API request with a pre-encoded JSON body.
    ///
    /// Use this only when the body is not `Encodable` — a heterogeneous
    /// `[String: Any]` built with `JSONSerialization`, for instance. It is NOT an
    /// encoder bypass: since #1633 the `body:` path applies no key conversion, so an
    /// `Encodable` body already ships its own `CodingKeys` verbatim. Prefer `body:`.
    ///
    /// - Parameters:
    ///   - method: HTTP method.
    ///   - path: API path relative to the base URL.
    ///   - rawBody: Pre-encoded JSON `Data`.
    /// - Returns: Decoded response of type T.
    func request<T: Decodable>(
        method: String,
        path: String,
        rawBody: Data
    ) async throws -> T {
        let identity = identitySession
        guard let baseURL else { throw APIError.noBaseURL }

        let target = try Self.resolve(path: path, against: baseURL)
        var urlRequest = URLRequest(url: target.url)
        urlRequest.httpMethod = method.uppercased()

        // Whose write this is, read before it is signed: by the time it fails, the user may have
        // logged out or another identity may have signed in, and it must not be queued for them.
        let queueable = OfflineQueue.isQueueable(path: path, method: method)
        var author: QueueAuthor?
        if queueable { author = await offlineQueue?.author() }

        // Attach Ed25519 auth token as Bearer header
        if cryptoService.isUnlocked {
            do {
                let token = try cryptoService.createAuthToken(method: method.uppercased(), path: target.signedPath)
                let nonceField = token.nonce.map { ",\"nonce\":\"\($0)\"" } ?? ""
                let authJSON = """
                {"pubkey":"\(token.pubkey)","timestamp":\(token.timestamp),"token":"\(token.token)"\(nonceField)}
                """
                urlRequest.setValue("Bearer \(authJSON)", forHTTPHeaderField: "Authorization")
            } catch {
                throw APIError.authTokenCreationFailed(error)
            }
        }

        urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        urlRequest.setValue("application/json", forHTTPHeaderField: "Accept")
        urlRequest.httpBody = rawBody

        // Execute request
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await self.data(for: urlRequest, on: session, identity: identity)
        } catch {
            // On network error for write operations, enqueue for offline replay — never one on a
            // never-queue list (identity, real-time, irreversible), which fails here and now.
            if queueable {
                await queueOffline(path: path, method: method, body: rawBody, author: author, session: identity)
            }
            throw APIError.networkError(error)
        }
        // An answer to an identity that has been removed since is nobody's: whoever asked would
        // store it for the next one (#4295).
        guard identity == identitySession else { throw CancellationError() }

        guard let httpResponse = response as? HTTPURLResponse else {
            throw APIError.requestFailed(statusCode: 0, body: "Non-HTTP response")
        }

        guard (200...299).contains(httpResponse.statusCode) else {
            let bodyString = String(data: data, encoding: .utf8) ?? "<binary>"
            throw APIError.requestFailed(statusCode: httpResponse.statusCode, body: bodyString)
        }

        if httpResponse.statusCode == 204 || data.isEmpty {
            if let empty = EmptyResponse() as? T {
                return empty
            }
        }

        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw APIError.decodingError(error)
        }
    }

    /// A request to a public route: no `Authorization` header and no offline queue.
    ///
    /// For the invite routes (`GET /api/invites/validate/:code`, `POST /api/invites/redeem`).
    /// They run before this device is a known user, so a header could not authenticate
    /// anything; the redeem body carries its own signed token instead. The offline queue is
    /// refused for the same reason: a redeem token is single-use and time-boxed, so replaying
    /// it later could only fail, and a queued retry would hide that from the person waiting
    /// on the screen.
    func publicRequest<T: Decodable>(
        method: String,
        path: String,
        rawBody: Data? = nil
    ) async throws -> T {
        guard let baseURL else { throw APIError.noBaseURL }

        let target = try Self.resolve(path: path, against: baseURL)
        var urlRequest = URLRequest(url: target.url)
        urlRequest.httpMethod = method.uppercased()
        urlRequest.setValue("application/json", forHTTPHeaderField: "Accept")
        if let rawBody {
            urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
            urlRequest.httpBody = rawBody
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await self.data(for: urlRequest, on: session, identity: nil)
        } catch {
            throw APIError.networkError(error)
        }

        guard let httpResponse = response as? HTTPURLResponse else {
            throw APIError.requestFailed(statusCode: 0, body: "Non-HTTP response")
        }
        guard (200...299).contains(httpResponse.statusCode) else {
            let bodyString = String(data: data, encoding: .utf8) ?? "<binary>"
            throw APIError.requestFailed(statusCode: httpResponse.statusCode, body: bodyString)
        }

        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw APIError.decodingError(error)
        }
    }

    /// `publicRequest` with a body generated from `packages/protocol/schemas/`.
    func publicRequest<T: Decodable>(
        method: String,
        path: String,
        wireBody: some Encodable
    ) async throws -> T {
        try await publicRequest(method: method, path: path, rawBody: try wireEncoder.encode(wireBody))
    }

    /// Fire-and-forget request with no response body expected.
    func request(
        method: String,
        path: String,
        body: (any Encodable)? = nil
    ) async throws {
        let _: EmptyResponse = try await request(method: method, path: path, body: body)
    }

    /// Request whose body is a type generated from `packages/protocol/schemas/`.
    ///
    /// Encodes with `wireEncoder` so the generated `CodingKeys` reach the wire
    /// verbatim. Prefer this over `body:` for every generated request type.
    func request<T: Decodable>(
        method: String,
        path: String,
        wireBody: some Encodable
    ) async throws -> T {
        try await request(method: method, path: path, rawBody: try wireEncoder.encode(wireBody))
    }

    /// Fire-and-forget variant of `request(method:path:wireBody:)`.
    func request(
        method: String,
        path: String,
        wireBody: some Encodable
    ) async throws {
        let _: EmptyResponse = try await request(method: method, path: path, wireBody: wireBody)
    }

    // MARK: - Session

    /// Tell the server this device's session is over (`POST /api/auth/me/logout`).
    ///
    /// The server decides what that costs the user: when it ends their last live
    /// session they are also clocked out of every hub, so a call is no longer routed
    /// to someone who has left (#2205). Logging out here while another device is
    /// still signed in leaves that device ringing.
    ///
    /// Must be sent BEFORE local state is wiped. The request is signed by the device
    /// key, which logout locks away; once it is gone the server never learns the
    /// session ended and keeps ringing a logged-out volunteer.
    func endSession() async throws {
        try await request(method: "POST", path: "/api/auth/me/logout")
    }

    // MARK: - CMS Entity Types

    /// The active hub's entity types — `GET /api/hubs/{hubId}/settings/cms/entity-types`.
    ///
    /// Never the unscoped route, which answers with every hub's types: with no hub active
    /// this throws why (`activeHubPath(_:)`) and sends nothing (#4183).
    func fetchEntityTypes() async throws -> EntityTypeListResponse {
        try await request(method: "GET", path: try activeHubPath("/api/settings/cms/entity-types"))
    }

    // MARK: - CMS Report Types

    /// Fetch CMS report type definitions from the settings endpoint.
    ///
    /// Calls `GET /api/hubs/{hubId}/settings/cms/report-types` — the active hub's types,
    /// never the unscoped route's (every hub's); with no hub active it throws why instead
    /// of sending anything (#4183). Returns the full
    /// generated `CMSReportTypeListResponseReportType` schema including
    /// CMS-specific fields like `hubId`, `isSystem`, `numberingEnabled`,
    /// `closedStatuses`, etc.
    ///
    /// Uses a plain `JSONDecoder` (no snake_case conversion) because the
    /// backend returns camelCase keys natively for this endpoint.
    func fetchCmsReportTypes() async throws -> [CMSReportTypeListResponseReportType] {
        let response: CMSReportTypeListResponse = try await request(
            method: "GET",
            path: try activeHubPath("/api/settings/cms/report-types")
        )
        return response.reportTypes
    }

    // MARK: - Telephony / SIP

    /// Fetch the volunteer's per-volunteer SIP credential.
    ///
    /// NOT hub-scoped, and the path is not `/api/hubs/{hubId}/…` — that spelling was a
    /// 404 on every deployed host (`webrtc.ts` is mounted at `/api/telephony`, and
    /// `routes/hubs.ts` has no `sip-token`). The credential is issued per VOLUNTEER:
    /// `vol_<pubkey16>` authorised by membership of *any* hub (`callerHasAnyHubAccess`),
    /// which is why one credential serves every member hub — and why Android's
    /// `ApiService.getSipConnectionParams()` takes no hub either.
    ///
    /// Called when the volunteer clocks in so a SIP account can be registered with
    /// Linphone.
    func getSipToken() async throws -> SipTokenResponse {
        return try await request(method: "GET", path: "/api/telephony/sip-token")
    }

    // MARK: - Version Check

    /// Compare this client's API version against the server's config.
    /// Returns `.unknown` on network failure — the app should not be blocked if offline.
    /// Uses a plain JSONDecoder because the server sends camelCase keys natively.
    func checkVersionCompatibility() async -> VersionStatus {
        do {
            let config = try await fetchAppConfig()

            if Self.apiVersion < config.minApiVersion {
                return .forceUpdate(minVersion: config.minApiVersion)
            }
            if Self.apiVersion < config.apiVersion {
                return .updateAvailable(latestVersion: config.apiVersion)
            }
            return .upToDate
        } catch {
            return .unknown
        }
    }

    /// Fetch the public `GET /api/config` document (unauthenticated).
    /// Uses a plain JSONDecoder because the endpoint returns camelCase keys
    /// (`apiVersion`, `minApiVersion`, `wsRelayUrl`), not snake_case.
    func fetchAppConfig() async throws -> AppConfig {
        guard let baseURL else { throw APIError.noBaseURL }

        let configURL = baseURL.appendingPathComponent("/api/config")
        var request = URLRequest(url: configURL, timeoutInterval: 10)
        request.httpMethod = "GET"
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        let (data, response) = try await self.data(for: request, on: bootstrapSession, identity: nil)
        guard let httpResponse = response as? HTTPURLResponse else {
            throw APIError.requestFailed(statusCode: 0, body: "Non-HTTP response")
        }
        guard (200...299).contains(httpResponse.statusCode) else {
            throw APIError.requestFailed(statusCode: httpResponse.statusCode, body: String(data: data, encoding: .utf8) ?? "")
        }
        return try JSONDecoder().decode(AppConfig.self, from: data)
    }

    // MARK: - Raw Authenticated Request (for OfflineQueue replay)

    /// Execute an authenticated request without decoding the response body.
    ///
    /// Used by `OfflineQueue` to replay queued write operations. Applies the same
    /// Ed25519 auth token, cert-pinning URLSession, and Content-Type headers as the
    /// generic `request<T>` overloads, but returns the raw HTTP status code and body
    /// string instead of a decoded value.
    ///
    /// - Parameters:
    ///   - method: HTTP method (POST, PUT, PATCH, DELETE).
    ///   - path: API path relative to the base URL.
    ///   - body: Pre-serialized JSON body string, or nil.
    ///   - signedAs: the identity the request must be signed by. Given one, the request is not
    ///     sent at all while the app is locked or another identity is signed in (#4296).
    /// - Returns: `(statusCode, responseBody)` tuple.
    /// - Throws: `CancellationError` when the identity was removed before the answer came.
    func rawRequest(method: String, path: String, body: String?, signedAs: String? = nil) async throws -> (Int, String) {
        let identity = identitySession
        guard let baseURL else { throw APIError.noBaseURL }

        let target = try Self.resolve(path: path, against: baseURL)
        var urlRequest = URLRequest(url: target.url)
        urlRequest.httpMethod = method.uppercased()
        urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        urlRequest.setValue("application/json", forHTTPHeaderField: "Accept")

        if signedAs != nil || cryptoService.isUnlocked {
            do {
                let token = try cryptoService.createAuthToken(method: method.uppercased(), path: target.signedPath)
                if let signedAs, token.pubkey != signedAs { throw CryptoServiceError.noKeyLoaded }
                let nonceField = token.nonce.map { ",\"nonce\":\"\($0)\"" } ?? ""
                let authJSON = """
                {"pubkey":"\(token.pubkey)","timestamp":\(token.timestamp),"token":"\(token.token)"\(nonceField)}
                """
                urlRequest.setValue("Bearer \(authJSON)", forHTTPHeaderField: "Authorization")
            } catch {
                throw APIError.authTokenCreationFailed(error)
            }
        }

        if let body {
            urlRequest.httpBody = body.data(using: .utf8)
        }

        let (data, response) = try await self.data(for: urlRequest, on: session, identity: identity)
        guard identity == identitySession else { throw CancellationError() }

        guard let httpResponse = response as? HTTPURLResponse else {
            throw APIError.requestFailed(statusCode: 0, body: "Non-HTTP response")
        }

        let bodyString = String(data: data, encoding: .utf8) ?? ""
        return (httpResponse.statusCode, bodyString)
    }

    // MARK: - Recovery Group API

    func enrollRecoveryGroup(_ body: [String: Any]) async throws -> OkResponse {
        let jsonData = try JSONSerialization.data(withJSONObject: body)
        return try await request(method: "POST", path: "/api/recovery-group/enroll", rawBody: jsonData)
    }

    func getRecoveryGroup(hubId: String) async throws -> RecoveryGroupInfo {
        try await request(method: "GET", path: "/api/recovery-group/\(hubId)")
    }

    func initiateRecovery(hubId: String, userIdentifier: String, newDevicePubkey: String) async throws -> RecoveryInitiateResponse {
        let body: [String: String] = [
            "hubId": hubId,
            "userIdentifier": userIdentifier,
            "newDevicePubkey": newDevicePubkey,
        ]
        return try await request(method: "POST", path: "/api/recovery-group/initiate", body: body)
    }

    func verifyRecoveryCode(sessionId: String, verificationCode: String) async throws -> RecoveryVerifyResponse {
        let body: [String: String] = [
            "sessionId": sessionId,
            "verificationCode": verificationCode,
        ]
        return try await request(method: "POST", path: "/api/recovery-group/initiate/verify", body: body)
    }

    func listRecoverySessions() async throws -> [RecoverySessionStatusResponse] {
        guard let hubId = hubContext.activeHubId else { throw APIError.noBaseURL }
        return try await request(method: "GET", path: "/api/recovery-group/sessions?hubId=\(hubId)")
    }

    /// Fetch the current user's share envelope from the recovery group.
    /// Returns the HPKE-encrypted Shamir share and its commitment.
    ///
    /// Mounted unscoped (`GET /api/recovery-group/shares/my?hubId=`, #2002), like every other
    /// recovery-group route — so no `hp()`, and the hub travels as a query parameter. The server
    /// returns only the caller's own envelope.
    func getMyShareEnvelope(hubId: String) async throws -> ShareEnvelopeResponse {
        try await request(method: "GET", path: "/api/recovery-group/shares/my?hubId=\(hubId)")
    }

    func getRecoverySession(sessionId: String) async throws -> RecoverySessionStatusResponse {
        try await request(method: "GET", path: "/api/recovery-group/session/\(sessionId)")
    }

    func contributeRecoveryShare(sessionId: String, encryptedShare: String, contributorSignature: String) async throws -> RecoveryContributeResponse {
        let body: [String: String] = [
            "encryptedShare": encryptedShare,
            "contributorSignature": contributorSignature,
        ]
        return try await request(method: "POST", path: "/api/recovery-group/session/\(sessionId)/contribute", body: body)
    }

    func cancelRecoverySession(sessionId: String) async throws -> OkResponse {
        try await request(method: "POST", path: "/api/recovery-group/session/\(sessionId)/cancel")
    }

    func storeUserRecoveryEnvelope(hubId: String, envelope: String) async throws -> OkResponse {
        let body: [String: String] = [
            "hubId": hubId,
            "envelope": envelope,
        ]
        return try await request(method: "POST", path: "/api/recovery-group/user-envelope", body: body)
    }

    /// A fresh single-use challenge to prove possession of this hub's share against (#2782).
    func requestShareLivenessChallenge(hubId: String) async throws -> ShareLivenessChallengeResponse {
        try await request(
            method: "POST",
            path: "/api/recovery-group/shares/liveness/challenge",
            wireBody: ShareLivenessChallengeRequest(hubID: hubId)
        )
    }

    /// Submit a liveness proof; the server verifies it against this holder's enrolled liveness key.
    func submitShareLivenessProof(_ body: ShareLivenessProof) async throws -> ShareLivenessProofResponse {
        try await request(method: "POST", path: "/api/recovery-group/shares/liveness", wireBody: body)
    }
}

// MARK: - Chunked File Upload

extension APIService {
    /// Bytes per chunk. The server refuses a chunk over 10 MB (routes/uploads.ts).
    static let uploadChunkSize = 5 * 1024 * 1024

    /// Upload an encrypted file into the active hub through the chunked path every
    /// client uses (#2462): init with the file's owner and its envelopes, one PUT
    /// per chunk, then complete. Files exist only inside a hub, so there is no
    /// unscoped variant.
    func uploadEncryptedFile(
        encryptedData: Data,
        owner: FileOwner,
        recipientEnvelopes: [SharedAdminEnvelope],
        encryptedMetadata: [EncryptedMetadataEntry]
    ) async throws -> UploadCompleteResponse {
        let chunkSize = Self.uploadChunkSize
        let totalChunks = max(1, (encryptedData.count + chunkSize - 1) / chunkSize)
        let started: UploadInitResponse = try await request(
            method: "POST",
            path: try activeHubPath("/api/uploads/init"),
            wireBody: UploadInitBody(
                encryptedMetadata: encryptedMetadata,
                owner: owner,
                recipientEnvelopes: recipientEnvelopes,
                totalChunks: totalChunks,
                totalSize: encryptedData.count
            )
        )
        for index in 0..<totalChunks {
            let start = index * chunkSize
            let end = min(start + chunkSize, encryptedData.count)
            try await putUploadChunk(encryptedData.subdata(in: start..<end), uploadID: started.uploadID, index: index)
        }
        return try await request(method: "POST", path: try activeHubPath("/api/uploads/\(started.uploadID)/complete"))
    }

    /// PUT one chunk as raw bytes — the JSON request helpers cannot carry a binary body.
    private func putUploadChunk(_ chunk: Data, uploadID: String, index: Int) async throws {
        let identity = identitySession
        guard let baseURL else { throw APIError.noBaseURL }
        let target = try Self.resolve(path: try activeHubPath("/api/uploads/\(uploadID)/chunks/\(index)"), against: baseURL)
        var urlRequest = URLRequest(url: target.url)
        urlRequest.httpMethod = "PUT"
        urlRequest.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        urlRequest.setValue("application/json", forHTTPHeaderField: "Accept")
        urlRequest.httpBody = chunk

        let token = try cryptoService.createAuthToken(method: "PUT", path: target.signedPath)
        let nonceField = token.nonce.map { ",\"nonce\":\"\($0)\"" } ?? ""
        let authJSON = """
        {"pubkey":"\(token.pubkey)","timestamp":\(token.timestamp),"token":"\(token.token)"\(nonceField)}
        """
        urlRequest.setValue("Bearer \(authJSON)", forHTTPHeaderField: "Authorization")

        let (data, response) = try await self.data(for: urlRequest, on: session, identity: identity)
        guard identity == identitySession else { throw CancellationError() }
        guard let httpResponse = response as? HTTPURLResponse,
              (200...299).contains(httpResponse.statusCode) else {
            let bodyString = String(data: data, encoding: .utf8) ?? "<binary>"
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            throw APIError.requestFailed(statusCode: code, body: bodyString)
        }
    }
}

// MARK: - Helper Types

/// Type-erased Encodable wrapper for passing heterogeneous body types.
/// Type-erases an `any Encodable` so `JSONEncoder` can encode it. Internal rather than
/// private because `APIServiceWireFormatTests` encodes the same existentials this way.
struct AnyEncodable: Encodable {
    private let encodeFunc: (Encoder) throws -> Void

    init(_ wrapped: any Encodable) {
        self.encodeFunc = { encoder in
            try wrapped.encode(to: encoder)
        }
    }

    func encode(to encoder: Encoder) throws {
        try encodeFunc(encoder)
    }
}

/// Placeholder for endpoints that return no body (204, empty response).
struct EmptyResponse: Decodable {
    init() {}
}

// MARK: - Certificate Pinning (H14)

/// URLSessionDelegate that enforces certificate pinning (see `CertificatePinValidator`).
/// A refused chain is a **hard failure** — the connection is cancelled with no fallback
/// to unpinned TLS. Shared by `APIService` and `WebSocketService`.
final class CertificatePinningDelegate: NSObject, URLSessionDelegate {
    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let serverTrust = challenge.protectionSpace.serverTrust else {
            completionHandler(.performDefaultHandling, nil)
            return
        }

        let host = challenge.protectionSpace.host
        switch CertificatePinValidator.evaluate(serverTrust, host: host) {
        case .loopbackExempt:
            // Local development: the system's own TLS validation still applies.
            completionHandler(.performDefaultHandling, nil)
        case .accept:
            completionHandler(.useCredential, URLCredential(trust: serverTrust))
        case .rejectUntrustedChain:
            #if DEBUG
            print("[CertPinning] HARD FAIL: untrusted chain for host: \(host). Connection refused.")
            #endif
            completionHandler(.cancelAuthenticationChallenge, nil)
        case .rejectPinMismatch(let observed):
            #if DEBUG
            print("[CertPinning] HARD FAIL: Pin mismatch for host: \(host). Connection refused.")
            #endif
            SecurityEventService.shared.report(
                .certPinMismatch(activePins: CertificatePins.pinned.sorted(), observedPins: observed)
            )
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }
}

/// What a hub-owned read answered: the active hub's response, or that no hub is active.
///
/// "No hub" is not "nothing changed": a list that kept its rows on `.noHub` would be
/// showing another hub's records outside any hub. `rows(_:)` makes the empty answer
/// flow through the same assignment as a loaded one.
enum HubOwnedRead<Response> {
    case noHub
    case loaded(Response)

    /// The rows to show: the active hub's, or none.
    func rows<Row>(_ extract: (Response) -> [Row]) -> [Row] {
        if case .loaded(let response) = self { return extract(response) }
        return []
    }

    /// The response, when there was a hub to ask.
    var response: Response? {
        if case .loaded(let response) = self { return response }
        return nil
    }

    var isNoHub: Bool {
        if case .noHub = self { return true }
        return false
    }
}

extension HubOwnedRead: Sendable where Response: Sendable {}
