import CoreGraphics
import Testing
@testable import Llamenos

/// A banner landing while a finger is down cannot move a one-tap security control (Lock,
/// Log out, Emergency wipe, Hang up) out from under it (#4065). Banner areas hold the height
/// they had when the finger went down, until the last finger lifts.
@Suite("One-tap security controls")
@MainActor
struct OneTapControlsTests {

    // MARK: - Held height

    @Test func aBannerArrivingMidPressWaitsForTheFingerToLift() {
        var area = HeldHeight()
        area.measured(0, held: false)

        // The finger is down on Lock; a 200pt pending-access notice arrives.
        area.measured(200, held: true)
        #expect(area.frameHeight(held: true) == 0, "Lock must stay where the finger is")

        // The finger lifts: the notice takes its space.
        area.released()
        #expect(area.frameHeight(held: false) == nil)
        // And the next press holds the notice's height, not the old one.
        #expect(area.frameHeight(held: true) == 200)
    }

    @Test func aBannerLeavingMidPressLeavesItsSpaceUntilTheFingerLifts() {
        var area = HeldHeight()
        area.measured(120, held: false)

        area.measured(0, held: true)
        #expect(area.frameHeight(held: true) == 120)

        area.released()
        #expect(area.frameHeight(held: true) == 0)
    }

    @Test func withNoFingerDownTheAreaTakesItsOwnHeight() {
        var area = HeldHeight()
        area.measured(80, held: false)
        area.measured(140, held: false)
        #expect(area.frameHeight(held: false) == nil)
        #expect(area.frameHeight(held: true) == 140)
    }

    // MARK: - Press hold

    @Test func theHoldLastsUntilTheLastFingerLifts() {
        let hold = PressHold()
        #expect(!hold.isHeld)

        hold.fingersWentDown(1)
        #expect(hold.isHeld)

        hold.fingersWentDown(1)
        hold.fingersLifted(1)
        #expect(hold.isHeld, "one finger is still down")

        hold.fingersLifted(1)
        #expect(!hold.isHeld)
    }

    @Test func aCancelledGestureReleasesTheHold() {
        let hold = PressHold()
        hold.fingersWentDown(2)
        hold.allLifted()
        #expect(!hold.isHeld)
    }

    @Test func moreLiftsThanPressesNeverLeaveTheHoldStuck() {
        let hold = PressHold()
        hold.fingersLifted(3)
        #expect(!hold.isHeld)
        hold.fingersWentDown(1)
        hold.fingersLifted(1)
        #expect(!hold.isHeld)
    }

    // MARK: - Guarded tap

    private let control = CGRect(x: 0, y: 300, width: 200, height: 44)

    @Test func aSteadyTapOnTheControlRunsIt() {
        #expect(GuardedPress.judge(translation: .zero, end: CGPoint(x: 100, y: 322), control: control) == .tapped)
    }

    @Test func aSteadyTapAfterTheControlMovedAwayIsAMissTheUserIsToldAbout() {
        // The finger is where Hang up was; a 200pt banner pushed Hang up down under it.
        let moved = control.offsetBy(dx: 0, dy: 200)
        #expect(GuardedPress.judge(translation: .zero, end: CGPoint(x: 100, y: 322), control: moved) == .missed)
    }

    @Test func aFingerThatMovesIsTheUsersOwnScrollAndStaysQuiet() {
        let translation = CGSize(width: 0, height: -GuardedPress.slop * 3)
        #expect(GuardedPress.judge(translation: translation, end: CGPoint(x: 100, y: 292), control: control) == .draggedAway)
        // Even when it lifts off a control that moved.
        #expect(GuardedPress.judge(translation: translation, end: CGPoint(x: 100, y: 292), control: control.offsetBy(dx: 0, dy: 200)) == .draggedAway)
    }

    @Test func aHeldFingersSmallDriftIsStillATap() {
        let drift = CGSize(width: 3, height: 4)
        #expect(GuardedPress.judge(translation: drift, end: CGPoint(x: 103, y: 326), control: control) == .tapped)
    }

    @Test func theGuardSaysSoUntilTheActionRuns() {
        let tapGuard = OneTapGuard()
        #expect(!tapGuard.missed)

        tapGuard.tapMissed()
        #expect(tapGuard.missed)

        var ran = 0
        tapGuard.run { ran += 1 }
        #expect(ran == 1)
        #expect(!tapGuard.missed, "the action ran: nothing left to say")
    }
}
