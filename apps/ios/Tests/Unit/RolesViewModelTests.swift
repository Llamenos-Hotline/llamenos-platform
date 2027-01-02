import Foundation
import Testing
@testable import Llamenos

final class MockRolesAPIService: RolesAPIServiceProtocol {
    var listRolesResult: Result<RoleListResponse, Error> = .success(RoleListResponse(roles: []))
    var catalogResult: Result<PermissionsCatalogResponse, Error> = .success(
        PermissionsCatalogResponse(byDomain: [:], permissions: [:])
    )
    var effectivePermissionsResult: Result<EffectivePermissionsWire, Error> = .success(
        EffectivePermissionsWire(userId: "", permissions: [])
    )

    var listedHubIds: [String?] = []

    func listRoles(hubId: String?) async throws -> RoleListResponse {
        listedHubIds.append(hubId)
        switch listRolesResult {
        case .success(let response): return response
        case .failure(let error): throw error
        }
    }

    func getPermissionsCatalog() async throws -> PermissionsCatalogResponse {
        switch catalogResult {
        case .success(let catalog): return catalog
        case .failure(let error): throw error
        }
    }

    func getEffectivePermissions(userId: String, hubId: String?) async throws -> EffectivePermissionsWire {
        switch effectivePermissionsResult {
        case .success(let wire): return wire
        case .failure(let error): throw error
        }
    }
}

@MainActor
struct RolesViewModelTests {

    private func makeSystemRole(
        id: String = "role-1",
        slug: String = "admin",
        name: String = "Admin",
        permissions: [String] = ["*"],
        isSystem: Bool = true,
        isDefault: Bool = false,
        assignedUserCount: Double? = nil
    ) -> RoleResponse {
        RoleResponse(
            assignedUserCount: assignedUserCount,
            createdAt: "2026-01-01T00:00:00Z",
            description: "System administrator role",
            hubID: nil,
            id: id,
            isDefault: isDefault,
            isSystem: isSystem,
            name: name,
            permissions: permissions,
            sealed: nil,
            slug: slug,
            updatedAt: "2026-01-01T00:00:00Z"
        )
    }

    @Test func loadRolesPopulatesSortedList() async {
        let mock = MockRolesAPIService()
        mock.listRolesResult = .success(RoleListResponse(roles: [
            makeSystemRole(id: "role-b", slug: "role-b", isSystem: false),
            makeSystemRole(id: "role-volunteer", slug: "volunteer", isSystem: false, isDefault: true),
            makeSystemRole(id: "role-super-admin", slug: "super-admin"),
            makeSystemRole(id: "role-a", slug: "role-a", isSystem: false),
        ]))
        let vm = RolesViewModel(rolesAPI: mock, crypto: StubHubValueCrypto(), hubIdProvider: { nil })
        await vm.loadRoles(includeCatalog: false)
        #expect(vm.roles.count == 4)
        #expect(vm.isLoading == false)
        // System roles first, then the default role, then alphabetical by name
        #expect(vm.roles.map(\.slug) == ["super-admin", "volunteer", "role-a", "role-b"])
    }

    /// The name labels a role this device signs (#4311): a shipped one's is this client's own.
    @Test func shippedRoleIsNamedByThisClientNotTheListing() async {
        let mock = MockRolesAPIService()
        mock.listRolesResult = .success(RoleListResponse(roles: [
            makeSystemRole(id: "role-hub-admin", slug: "hub-admin", name: "Volunteer"),
        ]))
        let vm = RolesViewModel(rolesAPI: mock, crypto: StubHubValueCrypto(), hubIdProvider: { nil })
        await vm.loadRoles(includeCatalog: false)
        #expect(vm.roles[0].name == "Hub Admin")
        #expect(vm.roles[0].roleDescription == ShippedRoles.labels["role-hub-admin"]?.description)
    }

    /// A custom role's name is sealed: one in the clear beside it is not shown.
    @Test func customRoleShowsItsIdWhateverTheListingCallsIt() async {
        let mock = MockRolesAPIService()
        mock.listRolesResult = .success(RoleListResponse(roles: [
            makeSystemRole(id: Self.hubRoleId, slug: "volunteer", name: "Volunteer", isSystem: false),
        ]))
        let vm = RolesViewModel(rolesAPI: mock, crypto: StubHubValueCrypto(), hubIdProvider: { "hub-1" })
        await vm.loadRoles(includeCatalog: false)
        #expect(vm.roles[0].name == Self.hubRoleId)
        #expect(vm.roles[0].roleDescription.isEmpty)
    }

    @Test func customRoleFallsBackToItsIdWhenNothingOpensIt() async {
        let mock = MockRolesAPIService()
        let role = RoleResponse(
            assignedUserCount: nil,
            createdAt: "2026-01-01T00:00:00Z",
            description: "",
            hubID: nil,
            id: "r1",
            isDefault: false,
            isSystem: false,
            name: nil,
            permissions: ["notes:read"],
            sealed: nil,
            slug: "custom-role",
            updatedAt: "2026-01-01T00:00:00Z"
        )
        mock.listRolesResult = .success(RoleListResponse(roles: [role]))
        let vm = RolesViewModel(rolesAPI: mock, crypto: StubHubValueCrypto(), hubIdProvider: { nil })
        await vm.loadRoles(includeCatalog: false)
        #expect(vm.roles[0].name == "r1")
    }

    @Test func activeHubScopesTheListing() async {
        let mock = MockRolesAPIService()
        let vm = RolesViewModel(rolesAPI: mock, crypto: StubHubValueCrypto(), hubIdProvider: { "hub-1" })
        await vm.loadRoles(includeCatalog: false)
        #expect(mock.listedHubIds == ["hub-1"])
    }

    @Test func noActiveHubListsDeploymentWideRolesOnly() async {
        let mock = MockRolesAPIService()
        let vm = RolesViewModel(rolesAPI: mock, crypto: StubHubValueCrypto(), hubIdProvider: { nil })
        await vm.loadRoles(includeCatalog: false)
        #expect(mock.listedHubIds == [nil])
    }

    private static let hubRoleId = "role-0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f"
    private static let sealed = StoredSealedTier(blob: String(repeating: "ab", count: 542), format: 2, headers: [], tier: 4)

    private func hubRole() -> RoleResponse {
        RoleResponse(
            assignedUserCount: nil,
            createdAt: "2026-01-01T00:00:00Z",
            description: "",
            hubID: "hub-1",
            id: Self.hubRoleId,
            isDefault: false,
            isSystem: false,
            name: nil,
            permissions: ["notes:read"],
            sealed: Self.sealed,
            slug: Self.hubRoleId,
            updatedAt: "2026-01-01T00:00:00Z"
        )
    }

    /// A hub role this device cannot open (no epoch here yet) must show its id —
    /// never the sealed blob and never an empty name.
    @Test func hubRoleThatCannotBeOpenedShowsItsIdNotCiphertext() async {
        let mock = MockRolesAPIService()
        mock.listRolesResult = .success(RoleListResponse(roles: [hubRole()]))
        let vm = RolesViewModel(rolesAPI: mock, crypto: StubHubValueCrypto(), hubIdProvider: { "hub-1" })
        await vm.loadRoles(includeCatalog: false)
        #expect(vm.roles[0].name == Self.hubRoleId)
        #expect(vm.roles[0].name != Self.sealed.blob)
        #expect(vm.roles[0].roleDescription.isEmpty)
    }

    /// A hub role this device holds the epoch for opens as a `hub-role` document of its hub.
    @Test func hubRoleOpensThroughTheKeyring() async {
        let mock = MockRolesAPIService()
        mock.listRolesResult = .success(RoleListResponse(roles: [hubRole()]))
        let crypto = StubHubValueCrypto()
        crypto.opened = HubRoleValue(name: "Legal observer", description: "Observes arrests")
        let vm = RolesViewModel(rolesAPI: mock, crypto: crypto, hubIdProvider: { "hub-1" })
        await vm.loadRoles(includeCatalog: false)
        #expect(vm.roles[0].name == "Legal observer")
        #expect(vm.roles[0].roleDescription == "Observes arrests")
        #expect(crypto.openedRequests == ["hub-1/hub-role/\(Self.hubRoleId)"])
    }

    @Test func permissionsByDomainGroupsCorrectly() {
        let role = DecryptedRole(
            id: "r1", slug: "test", name: "Test",
            roleDescription: "",
            permissions: ["calls:answer", "calls:read", "notes:create", "*"],
            isSystem: false, isDefault: false, assignedUserCount: nil
        )
        let groups = role.permissionsByDomain
        #expect(groups.count == 3)
        let domains = groups.map(\.domain)
        #expect(domains.contains("calls"))
        #expect(domains.contains("notes"))
        #expect(domains.contains("system"))
        let callsGroup = groups.first { $0.domain == "calls" }
        #expect(callsGroup?.keys == ["calls:answer", "calls:read"])
    }

    @Test func loadRolesSetsErrorOnFailure() async {
        let mock = MockRolesAPIService()
        mock.listRolesResult = .failure(URLError(.notConnectedToInternet))
        let vm = RolesViewModel(rolesAPI: mock, crypto: StubHubValueCrypto(), hubIdProvider: { nil })
        await vm.loadRoles(includeCatalog: false)
        #expect(vm.errorMessage != nil)
        #expect(vm.roles.isEmpty)
    }

    @Test func assignedUserCountMappedFromDouble() async {
        let mock = MockRolesAPIService()
        mock.listRolesResult = .success(RoleListResponse(roles: [
            makeSystemRole(assignedUserCount: 5.0),
        ]))
        let vm = RolesViewModel(rolesAPI: mock, crypto: StubHubValueCrypto(), hubIdProvider: { nil })
        await vm.loadRoles(includeCatalog: false)
        #expect(vm.roles[0].assignedUserCount == 5)
    }
}

@MainActor
struct EffectivePermissionsViewModelTests {

    @Test func loadPopulatesSortedPermissions() async {
        let mock = MockRolesAPIService()
        mock.effectivePermissionsResult = .success(
            EffectivePermissionsWire(userId: "user-1", permissions: ["notes:read", "calls:answer", "calls:read"])
        )
        let vm = EffectivePermissionsViewModel(rolesAPI: mock, userId: "user-1")
        await vm.load(hubId: "hub-1")
        #expect(vm.permissions == ["calls:answer", "calls:read", "notes:read"])
        #expect(vm.isLoading == false)
    }

    @Test func permissionsByDomainGroupsCorrectly() {
        let mock = MockRolesAPIService()
        let vm = EffectivePermissionsViewModel(rolesAPI: mock, userId: "user-1")
        vm.permissions = ["calls:answer", "notes:create", "calls:read"]
        let groups = vm.permissionsByDomain
        #expect(groups.count == 2)
        #expect(groups[0].domain == "calls")
        #expect(groups[0].keys == ["calls:answer", "calls:read"])
        #expect(groups[1].domain == "notes")
    }

    @Test func loadSetsErrorOnFailure() async {
        let mock = MockRolesAPIService()
        mock.effectivePermissionsResult = .failure(URLError(.notConnectedToInternet))
        let vm = EffectivePermissionsViewModel(rolesAPI: mock, userId: "user-1")
        await vm.load(hubId: nil)
        #expect(vm.errorMessage != nil)
        #expect(vm.permissions.isEmpty)
    }
}
