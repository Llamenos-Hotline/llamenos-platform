import SwiftUI

struct DeviceListView: View {
    @Environment(AppState.self) private var appState

    var body: some View {
        SecurityList(id: \SharedDevice.id, makeViewModel: { .devices(appState.apiService) }) { device in
            DeviceRow(device: device)
        }
        .navigationTitle(String(localized: "security_devices_title"))
    }
}

struct DeviceRow: View {
    let device: SharedDevice

    var body: some View {
        HStack {
            Image(systemName: device.platform == "ios" || device.platform == "android"
                ? "iphone" : "desktopcomputer")
                .foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    Text(device.deviceName ?? device.platform)
                        .font(.body)
                    if device.isCurrent {
                        Text(NSLocalizedString("security_devices_current", comment: "This device"))
                            .font(.caption2)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(.blue.opacity(0.1))
                            .clipShape(Capsule())
                    }
                }
                if let model = device.deviceModel {
                    Text(model)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer()
        }
        .accessibilityIdentifier("device-\(device.id)")
    }
}
