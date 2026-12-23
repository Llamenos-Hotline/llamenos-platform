package org.llamenos.hotline.helpers

import dagger.hilt.android.EntryPointAccessors
import kotlinx.coroutines.runBlocking
import org.llamenos.hotline.LlamenosApp
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.di.ApiServiceEntryPoint
import org.llamenos.protocol.CreateTagBody
import org.llamenos.protocol.HubTier
import org.llamenos.protocol.TagResponse

/**
 * A hub's tags as the signed-in device writes them.
 *
 * Android has no tag screen, so a tag scenario has nothing to tap. Its steps drive the tag API
 * through the app's own [ApiService]: the request is signed by the device key the scenario
 * signed in with and is judged by the server exactly as the app's own writes are.
 */
class TagApi(private val api: ApiService, private val hubId: String) {

    /** What the server answered to a create. A refusal keeps the status and body it came with. */
    sealed interface Creation {
        data class Stored(val tag: TagResponse) : Creation
        data class Refused(val status: Int, val body: String) : Creation
    }

    /** Ask the server to store the tag [slug] with its [sealed] value, answering what it said rather than throwing on a refusal. */
    fun create(id: String, slug: String, sealed: HubTier, color: String): Creation = runBlocking {
        try {
            Creation.Stored(
                api.request<TagResponse>(
                    "POST",
                    "/api/hubs/$hubId/tags",
                    CreateTagBody(id = id, name = slug, sealed = sealed, color = color),
                ),
            )
        } catch (e: ApiException) {
            Creation.Refused(e.code, e.message)
        }
    }

    companion object {
        /** The app's own request pipeline, from the running application. */
        fun ofTheApp(hubId: String): TagApi = TagApi(
            EntryPointAccessors.fromApplication(LlamenosApp.instance, ApiServiceEntryPoint::class.java).apiService(),
            hubId,
        )
    }
}
