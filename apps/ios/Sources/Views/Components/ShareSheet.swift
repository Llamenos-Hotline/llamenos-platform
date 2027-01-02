import SwiftUI
import UIKit

/// The system share sheet for text that admits someone to something. "Copy" is left out:
/// a copy goes through ``SensitivePasteboard``, which stays on this device and expires.
struct ShareSheet: UIViewControllerRepresentable {
    let text: String

    func makeUIViewController(context: Context) -> UIActivityViewController {
        let controller = UIActivityViewController(activityItems: [text], applicationActivities: nil)
        controller.excludedActivityTypes = [.copyToPasteboard]
        return controller
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
