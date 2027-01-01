import SwiftUI

struct SecurityEventsView: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        SecurityList(id: \SecurityEventListResponseEvent.id, makeViewModel: { .events(appState.apiService) }) { event in
            HStack {
                Image(systemName: iconForEventType(event.eventType))
                    .foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text(event.eventType.rawValue)
                        .font(.body)
                    Text(event.createdAt)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .navigationTitle(String(localized: "security_history_title"))
    }

    private func iconForEventType(_ type: SharedEventType) -> String {
        switch type {
        case .deviceRegister, .deviceRemove, .deviceRename: return "iphone"
        case .sessionCreate, .sessionTerminate, .sessionTerminateAll: return "key.fill"
        case .accountLockdown, .accountLockdownComplete: return "shield.fill"
        case .webauthnRegister, .webauthnAuthenticate: return "key.fill"
        default: return "exclamationmark.triangle"
        }
    }
}
