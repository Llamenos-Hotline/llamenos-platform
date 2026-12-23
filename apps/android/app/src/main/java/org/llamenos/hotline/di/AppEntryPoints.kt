package org.llamenos.hotline.di

import dagger.hilt.EntryPoint
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent
import org.llamenos.hotline.api.ApiService
import org.llamenos.hotline.api.HubOnboardApi
import org.llamenos.hotline.crypto.CryptoService
import org.llamenos.hotline.hub.ActiveHubState
import org.llamenos.hotline.hub.HubChainService
import org.llamenos.hotline.service.DeviceRegistrationManager
import org.llamenos.hotline.service.PushRegistrationManager
import org.llamenos.hotline.service.UnifiedPushGateway
import org.llamenos.hotline.telephony.LinphoneService

/**
 * Hilt entry points for accessing singletons from non-injected code.
 *
 * These are used by:
 * - Instrumentation test hooks (ScenarioHooks) to set the active hub
 * - Test step definitions to read the signing pubkey for admin promotion
 * - Test step definitions to wait for this device's keys to reach the server, which seals to them
 * - Test step definitions to read hub onboarding state back from the server
 * - Test step definitions to call an API the app has no screen for, as the signed-in device
 * - Test step definitions to have the app verify a hub's chain (and load its keyring) at a
 *   point the scenario chooses
 *
 * Entry points are defined in main source (not androidTest) because the
 * production Dagger component must implement them. @EntryPoint interfaces
 * in androidTest are not compiled into the production component by KSP.
 */
@EntryPoint
@InstallIn(SingletonComponent::class)
interface ActiveHubEntryPoint {
    fun activeHubState(): ActiveHubState
}

@EntryPoint
@InstallIn(SingletonComponent::class)
interface CryptoEntryPoint {
    fun cryptoService(): CryptoService
}

@EntryPoint
@InstallIn(SingletonComponent::class)
interface DeviceRegistrationEntryPoint {
    fun deviceRegistrationManager(): DeviceRegistrationManager
}

@EntryPoint
@InstallIn(SingletonComponent::class)
interface HubChainEntryPoint {
    fun hubChainService(): HubChainService
}

@EntryPoint
@InstallIn(SingletonComponent::class)
interface ApiServiceEntryPoint {
    fun apiService(): ApiService
}

@EntryPoint
@InstallIn(SingletonComponent::class)
interface HubOnboardApiEntryPoint {
    fun hubOnboardApi(): HubOnboardApi
}

/**
 * The real, singleton [LinphoneService] — the one the app itself registers with.
 *
 * Reached from `LiveSipRegistrationTest`, which drives it against a live PBX. The point of
 * going through the production Dagger graph rather than constructing one is that the thing
 * under test is then the service the app actually uses, liblinphone core and all.
 */
@EntryPoint
@InstallIn(SingletonComponent::class)
interface LinphoneEntryPoint {
    fun linphoneService(): LinphoneService
}

/**
 * Push registration state for instrumentation tests — lets step definitions
 * assert the real distributor state the app settled on after login (#955).
 */
@EntryPoint
@InstallIn(SingletonComponent::class)
interface PushRegistrationEntryPoint {
    fun pushRegistrationManager(): PushRegistrationManager
    fun unifiedPushGateway(): UnifiedPushGateway
}
