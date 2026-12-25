package org.llamenos.hotline.steps.common

import android.content.Intent
import android.net.Uri
import androidx.test.platform.app.InstrumentationRegistry
import dagger.hilt.android.EntryPointAccessors
import org.llamenos.hotline.LlamenosApp
import org.llamenos.hotline.crypto.KeystoreService
import org.llamenos.hotline.di.CryptoEntryPoint
import org.llamenos.hotline.steps.ActivityScenarioHolder

/**
 * Opens an invite link the way a person does: as an `ACTION_VIEW` intent for the
 * `llamenos://hub-invite` URL that the invite page's "Open in app" button redirects to
 * (apps/worker/routes/invite-page.ts), onto a device with no account on it.
 *
 * The intent goes through the real manifest — `DeepLinkActivity`'s intent filter, then
 * `DeepLinkValidator`, then `MainActivity` — so a link the manifest or the allowlist does
 * not route fails the scenario instead of being injected past them.
 */
object InviteLinkHarness {

    /** The URL `GET /onboarding/open?code=` redirects to, for [code] (or none). */
    fun deepLink(code: String?): String =
        if (code == null) "llamenos://hub-invite" else "llamenos://hub-invite?code=${Uri.encode(code)}"

    /**
     * Put the device back to a fresh install: the activity closed, the stored identity
     * gone and the in-memory keys dropped.
     */
    fun resetToFreshInstall(holder: ActivityScenarioHolder) {
        holder.close()
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        check(KeystoreService(context).clear()) { "the keystore did not clear: the next scenario would not start fresh" }
        EntryPointAccessors.fromApplication(LlamenosApp.instance, CryptoEntryPoint::class.java)
            .cryptoService().lock()
    }

    /** Fire the link at the app as a cold start, in a task of its own. */
    fun open(link: String) {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(link)).apply {
            setPackage(context.packageName)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        }
        context.startActivity(intent)
    }
}
