package org.llamenos.hotline.helpers

import dagger.hilt.android.EntryPointAccessors
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.llamenos.hotline.LlamenosApp
import org.llamenos.hotline.api.ApiException
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.di.ApiServiceEntryPoint
import org.llamenos.protocol.CreateRole
import org.llamenos.protocol.RoleListResponse
import org.llamenos.protocol.RoleResponse

/**
 * The deployment's roles as the signed-in device reaches them.
 *
 * Android has no role screen — roles are managed from the desktop client — so a role scenario
 * has nothing to tap. Its steps drive the role API through the app's own [ApiService]: the
 * request is signed by the device key the scenario enrolled and is judged by the server exactly
 * as the app's own requests are, which is what "I am logged in as an admin" is supposed to mean.
 * Nothing here names a role: callers find a role in [list] by what the scenario says about it,
 * and judge the caller by [callerHolds], never by who it is.
 */
class RoleApi(private val api: ApiService) {

    /** What the server answered to a delete. A refusal keeps the status and body it came with. */
    sealed interface Deletion {
        data object Deleted : Deletion
        data class Refused(val status: Int, val body: String) : Deletion
    }

    /** Every role the deployment lists to this caller. */
    fun list(): List<RoleResponse> = runBlocking {
        api.request<RoleListResponse>("GET", "/api/settings/roles")
    }.roles

    /**
     * Create a role carrying one permission the server's own catalog offers. The catalog is read, not
     * written down here: a permission renamed on the server must not turn this into a request the
     * server refuses for a reason unrelated to the scenario.
     */
    fun createCustom(): RoleResponse {
        val offered = runBlocking { api.request<JsonObject>("GET", "/api/settings/permissions") }
            .getValue("permissions").jsonObject.keys
        check(offered.isNotEmpty()) { "The server's permission catalog is empty" }
        return runBlocking { api.request<RoleResponse>("POST", "/api/settings/roles", CreateRole(listOf(offered.first()))) }
    }

    /** Ask the server to delete [id], answering what it said rather than throwing on a refusal. */
    fun delete(id: String): Deletion = runBlocking {
        try {
            api.requestNoContent("DELETE", "/api/settings/roles/$id")
            Deletion.Deleted
        } catch (e: ApiException) {
            Deletion.Refused(e.code, e.message)
        }
    }

    /** The permissions the server reports for this caller (`GET /api/auth/me`). */
    fun callerPermissions(): List<String> = runBlocking {
        api.request<JsonObject>("GET", "/api/auth/me")
    }.getValue("permissions").jsonArray.map { it.jsonPrimitive.content }

    companion object {
        /** The app's own request pipeline, from the running application. */
        fun ofTheApp(): RoleApi = RoleApi(
            EntryPointAccessors.fromApplication(LlamenosApp.instance, ApiServiceEntryPoint::class.java).apiService(),
        )
    }
}
