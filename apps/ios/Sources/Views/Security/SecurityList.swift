import SwiftUI

// MARK: - SecurityList

/// The list behind each security screen: loading, failed with retry, empty, or the rows.
struct SecurityList<Row, Content: View>: View {
    let id: KeyPath<Row, String>
    let makeViewModel: @MainActor () -> SecurityListViewModel<Row>
    @ViewBuilder let row: (Row) -> Content
    @State private var box = ViewModelBox<SecurityListViewModel<Row>>()

    var body: some View {
        let vm = resolvedViewModel

        ZStack {
            switch vm.phase {
            case .loading:
                ProgressView()
            case .failed(let message):
                LoadFailedView(message: message) { await vm.reload() }
            case .empty:
                ContentUnavailableView(
                    NSLocalizedString("common_no_data", comment: "No data available"),
                    systemImage: "shield"
                )
                .accessibilityIdentifier("security-list-empty")
            case .content:
                List {
                    LoadFailureSection(message: vm.load.failure) { await vm.reload() }
                    ForEach(vm.rows, id: id) { row($0) }
                }
                .refreshable { await vm.reload() }
            }
        }
        .task { await vm.reload() }
    }

    private var resolvedViewModel: SecurityListViewModel<Row> {
        if let existing = box.value { return existing }
        let created = makeViewModel()
        box.value = created
        return created
    }
}
