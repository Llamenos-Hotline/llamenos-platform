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
//  - `GuardedTapButtonStyle` + `OneTapGuard` + `MissedTapNotice`: Hang up, Ban & hang up and
//    Log out act on lift, as any button does. If the finger stays put but the control is no
//    longer under it when it lifts, the control says so ("Call not ended. Tap Hang Up
//    again.") instead of silently doing nothing. A press the finger drags away is the
//    user's own scroll, and stays quiet.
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
///
/// Accepted cost: a scroll that starts with the finger on Lock also locks. That is the safe
/// side to fail on: an unwanted lock costs a PIN, a lost one leaves the app open. Only Lock
/// uses this. Hang up, Log out, Emergency wipe and anything else destructive or irreversible
/// act on lift ([GuardedTapButtonStyle]), never on touch-down.
struct CommitOnPressButtonStyle: PrimitiveButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        CommitOnPressBody(configuration: configuration)
    }
}

private struct CommitOnPressBody: View {
    let configuration: PrimitiveButtonStyleConfiguration
    /// Whether a finger is down on the control. Gesture state, so SwiftUI puts it back to
    /// `false` when the press ends AND when the system cancels it (a scroll taking over, an
    /// alert, the view going away). A cancelled drag never calls `onEnded`, so plain `@State`
    /// cleared there could stay `true`: Lock would stay dimmed and ignore every later press.
    @GestureState private var pressed = false

    var body: some View {
        configuration.label
            .contentShape(Rectangle())
            .opacity(pressed ? 0.5 : 1)
            .simultaneousGesture(
                DragGesture(minimumDistance: 0)
                    .updating($pressed) { _, isPressed, _ in
                        // Once per press: the first update of a press finds it still false.
                        guard !isPressed else { return }
                        isPressed = true
                        #if UI_TESTING
                        OneTapPressSignal.post()
                        #endif
                        configuration.trigger()
                    }
            )
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { configuration.trigger() }
    }
}

// MARK: - Missed taps

/// The outcome of a one-tap security control's presses (the Android `OneTapGuard`). A
/// steady tap on the control that ends without its action running sets ``missed``, and the
/// screen shows a ``MissedTapNotice``; the next run of the action clears it.
@MainActor
@Observable
final class OneTapGuard {
    /// A steady tap on the control ended without its action running.
    private(set) var missed = false

    /// Runs the control's action, and records that the press reached it.
    func run(_ action: () -> Void) {
        missed = false
        action()
    }

    /// A steady tap ended off the control: it moved out from under the finger.
    func tapMissed() {
        missed = true
    }
}

/// What a press on a guarded control came to.
enum GuardedPress: Equatable {
    /// The finger stayed put and lifted on the control: run its action.
    case tapped
    /// The finger stayed put, but the control was no longer under it when it lifted:
    /// something moved it. Tell the user the action did not happen.
    case missed
    /// The finger moved: a scroll or a change of mind. Nothing to run, nothing to say.
    case draggedAway

    /// How far a finger may drift and still be tapping, in points (UIKit's tap slop).
    static let slop: CGFloat = 10

    /// - Parameters:
    ///   - translation: how far the finger moved, in window coordinates. Measured on the
    ///     screen, not against the control: the control may have moved, the finger did not.
    ///   - end: where the finger lifted, in window coordinates.
    ///   - control: the control's frame when the finger lifted, in window coordinates.
    static func judge(translation: CGSize, end: CGPoint, control: CGRect) -> GuardedPress {
        guard (translation.width * translation.width + translation.height * translation.height)
            <= slop * slop
        else { return .draggedAway }
        return control.insetBy(dx: -slop, dy: -slop).contains(end) ? .tapped : .missed
    }
}

/// A button that acts on lift, like any button, and says so when a tap did not take: a
/// steady tap that lifts after the control has moved out from under the finger sets its
/// ``OneTapGuard``'s `missed`. For Hang up and Log out, where acting on touch-down would
/// make a stray touch irreversible.
struct GuardedTapButtonStyle: PrimitiveButtonStyle {
    let tapGuard: OneTapGuard

    func makeBody(configuration: Configuration) -> some View {
        GuardedTapBody(configuration: configuration, tapGuard: tapGuard)
    }
}

private struct GuardedTapBody: View {
    let configuration: PrimitiveButtonStyleConfiguration
    let tapGuard: OneTapGuard
    @Environment(\.isEnabled) private var isEnabled
    /// Reset by SwiftUI when the press ends or is cancelled, so it can never stick.
    @GestureState private var pressed = false
    /// The control's frame in window coordinates, kept current as it moves.
    @State private var frame: CGRect = .zero

    var body: some View {
        configuration.label
            .contentShape(Rectangle())
            .opacity(pressed ? 0.6 : 1)
            .background(
                GeometryReader { proxy in
                    Color.clear
                        .onAppear { frame = proxy.frame(in: .global) }
                        .onChange(of: proxy.frame(in: .global)) { _, newFrame in frame = newFrame }
                }
            )
            .simultaneousGesture(
                DragGesture(minimumDistance: 0, coordinateSpace: .global)
                    .updating($pressed) { _, isPressed, _ in
                        // Once per press: the first update of a press finds it still false.
                        guard !isPressed else { return }
                        isPressed = true
                        #if UI_TESTING
                        OneTapPressSignal.post()
                        #endif
                    }
                    .onEnded { value in
                        // A press on a disabled control runs nothing, and that is not a miss.
                        guard isEnabled else { return }
                        switch GuardedPress.judge(translation: value.translation, end: value.location, control: frame) {
                        case .tapped: tapGuard.run { configuration.trigger() }
                        case .missed: tapGuard.tapMissed()
                        case .draggedAway: break
                        }
                    }
            )
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { tapGuard.run { configuration.trigger() } }
    }
}

/// What a missed tap on a one-tap control says, until its action runs. Show it while the
/// guard's `missed` is set; VoiceOver announces it as it appears.
struct MissedTapNotice: View {
    let message: String

    var body: some View {
        Text(message)
            .font(.brand(.footnote))
            .foregroundStyle(Color.brandDestructive)
            .frame(maxWidth: .infinity, alignment: .leading)
            .onAppear { UIAccessibility.post(notification: .announcement, argument: message) }
    }
}

// MARK: - UI-test hook

#if UI_TESTING
/// Tells `TestLateBanner` that a finger went down on a one-tap control. UI_TESTING only.
enum OneTapPressSignal {
    static let didBegin = Notification.Name("OneTapPressSignal.didBegin")

    /// Called by the one-tap button styles on the first update of a press, which is
    /// touch-down. The window's `PressHoldRecognizer` sees the same touch in the same
    /// dispatch, so the banner area is already held when the banner is laid out.
    static func post() {
        NotificationCenter.default.post(name: didBegin, object: nil)
    }
}

/// UI-test hook (#4065). With the `--test-banner-on-press` launch argument, a 200pt banner
/// lands in the shell's banner area the moment a finger goes down on a one-tap control
/// (`CommitOnPressButtonStyle`, `GuardedTapButtonStyle`), and stays: what a hub notice
/// arriving mid-tap does. XCUITests press a one-tap control through it and assert the
/// control still acted. Compiled only into UI_TESTING builds.
///
/// It waits for a press on a one-tap control, not for any touch: a test reaches the control
/// by tapping and scrolling first, and a banner those touches raised would already be laid
/// out when the control is pressed, proving nothing about a banner landing mid-press.
struct TestLateBanner: View {
    @State private var shown = false
    private let enabled = ProcessInfo.processInfo.arguments.contains("--test-banner-on-press")

    var body: some View {
        VStack(spacing: 0) {
            if shown {
                Color.orange
                    .frame(height: 200)
                    .frame(maxWidth: .infinity)
                    .accessibilityElement()
                    .accessibilityIdentifier("test-late-banner")
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: OneTapPressSignal.didBegin)) { _ in
            if enabled { shown = true }
        }
    }
}
#endif
