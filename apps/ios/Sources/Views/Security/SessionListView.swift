import SwiftUI

struct SessionListView: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        SecurityList(id: \Session.id, makeViewModel: { .sessions(appState.apiService) }) { session in
            SessionRow(session: session)
        }
        .navigationTitle(String(localized: "security_sessions_title"))
    }
}

struct SessionRow: View {
    let session: Session

    var body: some View {
        HStack {
            Image(systemName: "key.fill")
                .foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    Text(session.platform ?? "Unknown")
                        .font(.body)
                    if session.isCurrent {
                        Text(NSLocalizedString("security_sessions_current", comment: "Current session"))
                            .font(.caption2)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(.blue.opacity(0.1))
                            .clipShape(Capsule())
                    }
                }
                Text("Created: \(session.createdAt)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
        }
    }
}
