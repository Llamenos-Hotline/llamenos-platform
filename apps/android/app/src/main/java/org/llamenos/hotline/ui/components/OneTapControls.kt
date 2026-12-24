package org.llamenos.hotline.ui.components

import androidx.annotation.StringRes
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.Stable
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.SuspendingPointerInputModifierNode
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.node.CompositionLocalConsumerModifierNode
import androidx.compose.ui.node.DelegatingNode
import androidx.compose.ui.node.LayoutModifierNode
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.node.currentValueOf
import androidx.compose.ui.node.requireLayoutCoordinates
import androidx.compose.ui.platform.InspectorInfo
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.constrainHeight

/*
 * One-tap security controls — Lock, Log out, Emergency wipe, Hang up — never silently fail
 * to happen (#4065). A Lock that does not lock and says nothing leaves the app open.
 *
 * In a merge-group run, a Settings → Lock tap never reached `onLock`. The hub notices above
 * the tab arrive asynchronously (chain reads, key events, pending access). When one of them
 * changes height while a finger is down, the button moves out from under the finger. A held
 * finger keeps reporting small moves; the first one after the shift lands outside the button,
 * and Compose cancels the tap.
 *
 * Two guards, used together:
 *
 *  - [HoldBannersWhilePressed] and [holdHeightWhilePressed]. While a finger is down, every
 *    banner area keeps the height it had when the finger went down. A banner that arrives,
 *    grows or goes during a press takes its new height when the finger lifts. A control below
 *    a banner area cannot move under a tap.
 *  - [OneTapGuard], [reportMissedTap] and [MissedTapNotice]. If the finger stays still
 *    (within touch slop, measured on the screen rather than against the control, which may
 *    have moved), and the press still doesn't reach the control's action, the control says
 *    so: "Not locked. Tap Lock again." A press the finger drags away is the user's own
 *    scroll, and stays quiet.
 */

/** Whether a finger is down anywhere inside the nearest [HoldBannersWhilePressed]. */
private val LocalPressHeld = staticCompositionLocalOf<State<Boolean>> { NeverHeld }

/** Outside a [HoldBannersWhilePressed] no press is tracked, and nothing is held. */
private val NeverHeld: State<Boolean> = mutableStateOf(false)

/**
 * Tracks whether a finger is down anywhere in [content], for the banner areas inside it that
 * use [holdHeightWhilePressed]. It only watches: it consumes nothing and never delays an
 * event, so every control inside it behaves as it would without it.
 *
 * The watcher runs in the Initial pass, before any control below it sees the DOWN, so the
 * hold is in place before the press can be judged.
 */
@Composable
fun HoldBannersWhilePressed(
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    val held: MutableState<Boolean> = remember { mutableStateOf(false) }
    Box(
        modifier = modifier.pointerInput(held) {
            awaitPointerEventScope {
                while (true) {
                    val event = awaitPointerEvent(PointerEventPass.Initial)
                    held.value = event.changes.any { it.pressed }
                }
            }
        },
        propagateMinConstraints = true,
    ) {
        CompositionLocalProvider(LocalPressHeld provides held, content = content)
    }
}

/**
 * A banner area whose height can change at any time: while a finger is down inside the
 * enclosing [HoldBannersWhilePressed], it keeps the height it last had with no finger down.
 * What grows during the press is clipped, what goes leaves its space, until the finger lifts.
 * Everything laid out after this area stays where the finger saw it.
 */
fun Modifier.holdHeightWhilePressed(): Modifier = this.clipToBounds() then HoldHeightElement

private data object HoldHeightElement : ModifierNodeElement<HoldHeightNode>() {
    override fun create(): HoldHeightNode = HoldHeightNode()
    override fun update(node: HoldHeightNode) = Unit
    override fun InspectorInfo.inspectableProperties() {
        name = "holdHeightWhilePressed"
    }
}

private class HoldHeightNode : Modifier.Node(), LayoutModifierNode, CompositionLocalConsumerModifierNode {
    /** The height measured while no finger was down; -1 before the first measure. */
    private var unheldHeight = -1

    override fun MeasureScope.measure(measurable: Measurable, constraints: Constraints): MeasureResult {
        val placeable = measurable.measure(constraints)
        // Read in measure, so the press starting or ending re-measures this area.
        val held = currentValueOf(LocalPressHeld).value
        val height = if (held && unheldHeight >= 0) {
            constraints.constrainHeight(unheldHeight)
        } else {
            placeable.height.also { unheldHeight = it }
        }
        return layout(placeable.width, height) { placeable.place(0, 0) }
    }
}

/**
 * The outcome of a one-tap security control's presses. Run the control's action through
 * [run]. A steady press on the control that ends without [run] sets [missed]; the next
 * [run] clears it.
 */
@Stable
class OneTapGuard {
    /** A steady tap on the control ended without its action running. */
    var missed: Boolean by mutableStateOf(false)
        private set

    private var ranDuringPress = false

    /** Runs the control's action, and records that the press reached it. */
    fun run(action: () -> Unit) {
        ranDuringPress = true
        missed = false
        action()
    }

    internal fun pressStarted() {
        ranDuringPress = false
    }

    internal fun pressEnded(steady: Boolean) {
        if (steady && !ranDuringPress) missed = true
    }
}

@Composable
fun rememberOneTapGuard(): OneTapGuard = remember { OneTapGuard() }

/**
 * Watches presses on this control for [guard]. Put it on the control itself, and run the
 * control's `onClick` through [OneTapGuard.run]. It only watches: the control's own click
 * handling decides the tap, as it always does.
 *
 * [enabled] must follow the control's own `enabled`. A press on a disabled control runs
 * nothing, and that is not a missed tap.
 */
fun Modifier.reportMissedTap(guard: OneTapGuard, enabled: Boolean = true): Modifier =
    if (enabled) this then MissedTapElement(guard) else this

private data class MissedTapElement(val guard: OneTapGuard) : ModifierNodeElement<MissedTapNode>() {
    override fun create(): MissedTapNode = MissedTapNode(guard)
    override fun update(node: MissedTapNode) {
        node.guard = guard
    }
    override fun InspectorInfo.inspectableProperties() {
        name = "reportMissedTap"
    }
}

private class MissedTapNode(var guard: OneTapGuard) : DelegatingNode() {
    init {
        delegate(
            SuspendingPointerInputModifierNode {
                awaitEachGesture {
                    // Initial pass: seen before the control's own click handling.
                    val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                    val pressGuard = guard
                    pressGuard.pressStarted()
                    // Where the finger is on screen. The control may move under it; the finger's
                    // own movement is what tells a tap from a drag.
                    val origin = requireLayoutCoordinates().localToRoot(down.position)
                    var steady = true
                    while (true) {
                        // Final pass: after the control has run (or not run) its click on this event.
                        val change = awaitPointerEvent(PointerEventPass.Final).changes
                            .firstOrNull { it.id == down.id } ?: break
                        val moved = requireLayoutCoordinates().localToRoot(change.position) - origin
                        if (moved.getDistance() > viewConfiguration.touchSlop) steady = false
                        if (!change.pressed) break
                    }
                    pressGuard.pressEnded(steady)
                }
            },
        )
    }
}

/**
 * What a missed tap on a one-tap control says, until the control's action runs. It scrolls
 * itself into view (whatever moved the control may have moved it off screen), and screen
 * readers announce it at once.
 */
@Composable
fun MissedTapNotice(
    guard: OneTapGuard,
    @StringRes message: Int,
    modifier: Modifier = Modifier,
) {
    if (guard.missed) {
        val inView = remember { BringIntoViewRequester() }
        LaunchedEffect(inView) { inView.bringIntoView() }
        Text(
            text = stringResource(message),
            color = MaterialTheme.colorScheme.error,
            style = MaterialTheme.typography.bodyMedium,
            modifier = modifier
                .bringIntoViewRequester(inView)
                .semantics { liveRegion = LiveRegionMode.Assertive },
        )
    }
}
