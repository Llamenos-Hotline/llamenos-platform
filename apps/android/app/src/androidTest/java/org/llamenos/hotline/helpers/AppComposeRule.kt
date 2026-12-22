package org.llamenos.hotline.helpers

import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule

/**
 * The Compose test rule for any test that drives the real app (`MainActivity`).
 *
 * The rule replaces the app's Recomposer for every Activity launched under it, so its
 * effect context becomes the dispatcher of every `LaunchedEffect`, `collectAsState` and
 * `rememberCoroutineScope` coroutine in the app while the test runs.
 *
 * It must dispatch: the `v2` rule runs composition on a `StandardTestDispatcher`, which
 * queues each resumption and runs it only on the UI thread, as production does. An
 * unconfined dispatcher resumes a coroutine on whichever thread resumed it, so a
 * `StateFlow` set on a worker thread ran the Recomposer there while the main thread was
 * drawing: "performMeasureAndLayout called during measure layout" (#2406).
 *
 * It must be the `v2` rule, not a `StandardTestDispatcher` handed to the `v1` one. Only
 * the `v2` rule runs what is queued on the dispatcher while it waits for idle. The `v1`
 * rule runs it only when a recomposition advances the clock, so a coroutine that
 * recomposes nothing never starts: the one `performScrollTo` launches left the list
 * where it was, and `performScrollTo`, which repeats until the node is in view, never
 * returned (#3880).
 */
fun createAppComposeRule(): ComposeTestRule = createEmptyComposeRule()
