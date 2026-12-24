import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass

// One-tap security controls (Lock, Log out, Emergency wipe, Hang up) never silently fail to
// happen (#4065). A Lock that does not lock and says nothing leaves the app open.
//
// The banners stacked above the tabs (hub chain, group keys, pending access, incidents, the
// offline queue) arrive asynchronously. One that changes height while a finger is down moves
// the control out from under the finger, and the tap can be lost. Two guards:
//
//  - `PressHold` + `.holdHeightWhilePressed()`: while any finger is down in the window, every
//    banner area keeps the height it had when the finger went down. A banner that arrives,
//    grows or goes mid-press takes its new height when the last finger lifts, so nothing
//    below a banner area moves under a tap.
//  - `CommitOnPressButtonStyle`: Lock takes effect when the finger goes down, so no later
//    movement can drop it. Every press on Lock locks.
//
// The Android client does the same (OneTapControls.kt).

// MARK: - Press hold

/// Whether a finger is down anywhere in the window. Fed by `PressHoldRecognizer`; read by
/// `.holdHeightWhilePressed()` through the environment.
@MainActor
@Observable
final class PressHold {
    private(set) var isHeld = false
    @ObservationIgnored private var fingersDown = 0

    func fingersWentDown(_ count: Int) {
        guard count > 0 else { return }
        fingersDown += count
        if !isHeld { isHeld = true }
    }

    func fingersLifted(_ count: Int) {
        fingersDown = max(0, fingersDown - count)
        if fingersDown == 0, isHeld { isHeld = false }
    }

    /// Every touch ended or was cancelled at once.
    func allLifted() {
        fingersDown = 0
        if isHeld { isHeld = false }
    }
}

/// Watches every touch in its window for `PressHold`. It never recognizes, so it never
/// cancels, delays or prevents a touch or another recognizer: every control behaves as it
/// would without it.
final class PressHoldRecognizer: UIGestureRecognizer {
    weak var pressHold: PressHold?

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        pressHold?.fingersWentDown(touches.count)
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        lifted(touches)
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        lifted(touches)
    }

    private func lifted(_ touches: Set<UITouch>) {
        pressHold?.fingersLifted(touches.count)
        // The gesture is over once the last finger is up; failing ends it without acting.
        if pressHold?.isHeld != true { state = .failed }
    }

    override func reset() {
        super.reset()
        pressHold?.allLifted()
    }

    override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { false }

    override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }
}

/// Puts a `PressHoldRecognizer` on the window this view is in. Place it once, as a
/// background of the app's root view.
struct PressHoldInstaller: UIViewRepresentable {
    let pressHold: PressHold

    func makeUIView(context: Context) -> InstallerView {
        let view = InstallerView()
        view.isUserInteractionEnabled = false
        view.recognizer.pressHold = pressHold
        return view
    }

    func updateUIView(_ uiView: InstallerView, context: Context) {
        uiView.recognizer.pressHold = pressHold
    }

    final class InstallerView: UIView {
        let recognizer = PressHoldRecognizer(target: nil, action: nil)

        override func didMoveToWindow() {
            super.didMoveToWindow()
            recognizer.view?.removeGestureRecognizer(recognizer)
            guard let window else { return }
            recognizer.cancelsTouchesInView = false
            recognizer.delaysTouchesBegan = false
            recognizer.delaysTouchesEnded = false
            window.addGestureRecognizer(recognizer)
        }
    }
}

// MARK: - Held height

/// The height a banner area shows: its own, or while a finger is down, the one it had when
/// the finger went down.
struct HeldHeight: Equatable {
    /// The height the area's content wants now.
    private(set) var natural: CGFloat = 0
    /// The height the area keeps while a finger is down.
    private(set) var atPress: CGFloat = 0

    mutating func measured(_ height: CGFloat, held: Bool) {
        natural = height
        if !held { atPress = height }
    }

    /// The last finger lifted: what changed during the press now shows, and is what the next
    /// press holds.
    mutating func released() {
        atPress = natural
    }

    /// The frame height to apply: none (the content's own) unless a finger is down.
    func frameHeight(held: Bool) -> CGFloat? {
        held ? atPress : nil
    }
}

private struct HoldHeightWhilePressed: ViewModifier {
    @Environment(PressHold.self) private var pressHold: PressHold?
    @State private var height = HeldHeight()

    func body(content: Content) -> some View {
        let held = pressHold?.isHeld ?? false
        content
            // The content's own height, even while the frame below holds another.
            .fixedSize(horizontal: false, vertical: true)
            .background(
                GeometryReader { proxy in
                    Color.clear
                        .onAppear { height.measured(proxy.size.height, held: held) }
                        .onChange(of: proxy.size.height) { _, newHeight in
                            height.measured(newHeight, held: held)
                        }
                }
            )
            .frame(height: height.frameHeight(held: held), alignment: .top)
            .clipped()
            .onChange(of: held) { _, nowHeld in
                if !nowHeld { height.released() }
            }
    }
}

extension View {
    /// A banner area whose height can change at any time keeps the height it had when a
    /// finger went down until the last finger lifts, so it cannot move a control under a tap.
    func holdHeightWhilePressed() -> some View {
        modifier(HoldHeightWhilePressed())
    }
}

// MARK: - Commit on press

/// A button that acts when the finger goes down, not when it lifts. For Lock: nothing that
/// moves under the finger afterwards can drop it, and a press on Lock always locks.
struct CommitOnPressButtonStyle: PrimitiveButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        CommitOnPressBody(configuration: configuration)
    }
}

private struct CommitOnPressBody: View {
    let configuration: PrimitiveButtonStyleConfiguration
    @State private var pressed = false

    var body: some View {
        configuration.label
            .contentShape(Rectangle())
            .opacity(pressed ? 0.5 : 1)
            .simultaneousGesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { _ in
                        guard !pressed else { return }
                        pressed = true
                        configuration.trigger()
                    }
                    .onEnded { _ in pressed = false }
            )
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { configuration.trigger() }
    }
}
