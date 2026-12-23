import Foundation
import Testing
@testable import Llamenos

// The instance administrator's channel and number assignment (#3954): what the screen
// loads, what it shows as refused (unassigned, or held by an archived hub), what a change
// puts on the wire, and that a refusal leaves what was shown as it was.

private func makeHub(_ id: String, name: String) -> SharedHub {
    SharedHub(
        createdAt: "2026-01-01T00:00:00Z", createdBy: "pub001", description: nil, id: id, name: name,
        phoneNumber: nil, phoneNumbers: nil, slug: id, status: .active, timezone: "UTC", updatedAt: "2026-01-01T00:00:00Z"
    )
}

private func channel(
    _ kind: SharedAssignChannelRequestChannel, hub: String?, status: ChannelAssignmentStatus, identity: String? = nil
) -> ChannelAssignment {
    ChannelAssignment(channel: kind, hubID: hub, identity: identity, status: status)
}

private func response(
    channels: [ChannelAssignment], numbers: [ChannelAssignmentsResponseNumber] = [], active: [String] = ["hub-a", "hub-b"]
) -> ChannelAssignmentsResponse {
    ChannelAssignmentsResponse(activeHubIDS: active, channels: channels, numbers: numbers)
}

/// A server that holds `state`, answers reads with it and writes with `onWrite`.
private func serve(
    _ api: MockHubAPIService,
    state: ChannelAssignmentsResponse,
    hubs: [SharedHub],
    onWrite: @escaping (String, String) throws -> ChannelAssignmentsResponse
) {
    api.requestStub = { method, path in
        switch (method, path) {
        case ("GET", "/api/hubs"): return HubsListResponse(hubs: hubs)
        case ("GET", "/api/provider-setup/channel-assignments"): return state
        case ("PUT", _): return try onWrite(method, path)
        default: throw URLError(.unsupportedURL)
        }
    }
}

@MainActor
struct ChannelAssignmentsViewModelTests {
    private let hubs = [makeHub("hub-a", name: "Northside"), makeHub("hub-b", name: "Southside"), makeHub("hub-old", name: "Closed")]

    @Test func loadListsEveryChannelAndOffersOnlyActiveHubs() async {
        let api = MockHubAPIService()
        serve(api, state: response(channels: [
            channel(.telegram, hub: nil, status: .unassigned, identity: "hotline_bot"),
            channel(.rcs, hub: "hub-a", status: .assigned),
        ]), hubs: hubs) { _, _ in throw URLError(.badServerResponse) }
        let vm = ChannelAssignmentsViewModel(apiService: api)

        await vm.load()

        #expect(vm.channels.map(\.channel) == [.telegram, .rcs])
        #expect(vm.refusedChannels.map(\.channel) == [.telegram])
        #expect(vm.hubs.map(\.id) == ["hub-a", "hub-b"], "an archived hub cannot be given anything")
        #expect(vm.hubName("hub-b") == "Southside")
        #expect(vm.errorMessage == nil)
        // The decision is instance-wide: no request goes through a hub path.
        #expect(api.requestedPaths.allSatisfy { !$0.contains("/hubs/") })
    }

    // An archived hub keeps what it held, and its deliveries are refused until an active hub
    // is given it (#3954): the screen names that hub and calls the item refused.
    @Test func whatAnArchivedHubHoldsIsRefusedAndNamesThatHub() async {
        let api = MockHubAPIService()
        let held = ChannelAssignmentsResponseNumber(hubID: "hub-old", number: "+15550100009", source: .provisioned, status: .archivedHub)
        serve(api, state: response(channels: [
            channel(.telegram, hub: "hub-old", status: .archivedHub),
            channel(.rcs, hub: "hub-a", status: .assigned),
        ], numbers: [held]), hubs: hubs) { _, _ in throw URLError(.badServerResponse) }
        let vm = ChannelAssignmentsViewModel(apiService: api)

        await vm.load()

        #expect(vm.refusedChannels.map(\.channel) == [.telegram])
        #expect(vm.numbers.first?.status.refused == true)
        #expect(vm.hubName("hub-old") == "Closed", "the archived hub is named, though it cannot be chosen")
        #expect(vm.hubs.map(\.id) == ["hub-a", "hub-b"])
    }

    @Test func assigningAChannelSendsItsHubAndShowsTheListTheServerAnswers() async {
        let api = MockHubAPIService()
        let initial = response(channels: [channel(.telegram, hub: nil, status: .unassigned)])
        serve(api, state: initial, hubs: hubs) { _, _ in
            response(channels: [channel(.telegram, hub: "hub-b", status: .assigned)])
        }
        let vm = ChannelAssignmentsViewModel(apiService: api)
        await vm.load()

        await vm.assign(channel: .telegram, to: "hub-b")

        let put = api.requests.last
        #expect(put?.method == "PUT")
        #expect(put?.path == "/api/provider-setup/channel-assignments")
        #expect(put?.body?.contains("\"channel\":\"telegram\"") == true)
        #expect(put?.body?.contains("\"hubId\":\"hub-b\"") == true)
        #expect(vm.refusedChannels.isEmpty)
        #expect(vm.channels.first?.hubID == "hub-b")
    }

    @Test func releasingAChannelLeavesTheHubOutOfTheBody() async {
        let api = MockHubAPIService()
        serve(api, state: response(channels: [channel(.rcs, hub: "hub-a", status: .assigned)]), hubs: hubs) { _, _ in
            response(channels: [channel(.rcs, hub: nil, status: .unassigned)])
        }
        let vm = ChannelAssignmentsViewModel(apiService: api)
        await vm.load()

        await vm.assign(channel: .rcs, to: nil)

        #expect(api.requests.last?.body?.contains("hubId") == false, "an omitted hubId is how a release is sent")
        #expect(vm.refusedChannels.map(\.channel) == [.rcs])
    }

    @Test func aRefusalKeepsWhatWasShownAndIsReported() async {
        let api = MockHubAPIService()
        serve(api, state: response(channels: [channel(.telegram, hub: nil, status: .unassigned)]), hubs: hubs) { _, _ in
            throw APIError.requestFailed(statusCode: 409, body: "{\"error\":\"archived\"}")
        }
        let vm = ChannelAssignmentsViewModel(apiService: api)
        await vm.load()

        await vm.assign(channel: .telegram, to: "hub-old")

        #expect(vm.errorMessage != nil)
        #expect(vm.refusedChannels.map(\.channel) == [.telegram])
        #expect(!vm.isSaving)
    }

    @Test func aTypedNumberIsGivenToTheChosenHubAndTheFormEmpties() async {
        let api = MockHubAPIService()
        let held = ChannelAssignmentsResponseNumber(hubID: "hub-b", number: "+15550100002", source: .declared, status: .assigned)
        serve(api, state: response(channels: []), hubs: hubs) { _, _ in response(channels: [], numbers: [held]) }
        let vm = ChannelAssignmentsViewModel(apiService: api)
        await vm.load()

        vm.newNumber = " +15550100002 "
        #expect(!vm.canGiveNewNumber, "no hub chosen yet")
        vm.newNumberHubID = "hub-b"
        #expect(vm.canGiveNewNumber)
        await vm.giveNewNumber()

        let put = api.requests.last
        #expect(put?.path == "/api/provider-setup/number-assignments")
        #expect(put?.body?.contains("\"number\":\"+15550100002\"") == true)
        #expect(put?.body?.contains("\"hubId\":\"hub-b\"") == true)
        #expect(vm.numbers.map(\.number) == ["+15550100002"])
        #expect(vm.newNumber.isEmpty)
    }

    @Test func aRefusedNumberStaysInTheForm() async {
        let api = MockHubAPIService()
        serve(api, state: response(channels: []), hubs: hubs) { _, _ in
            throw APIError.requestFailed(statusCode: 409, body: "{}")
        }
        let vm = ChannelAssignmentsViewModel(apiService: api)
        await vm.load()
        vm.newNumber = "+15550100003"
        vm.newNumberHubID = "hub-a"

        await vm.giveNewNumber()

        #expect(vm.newNumber == "+15550100003")
        #expect(vm.errorMessage != nil)
    }
}
