//! Seeded entry points for the instruction benches (feature `bench-seams`; also
//! compiled for this crate's own tests).
//!
//! A thread-key mint draws a fresh keypair from the OS RNG (`crate::rng::with_os_rng`),
//! so an instruction count of a mint (or of an adopt, whose fixture is a mint) wobbles
//! by ~0.3% from run to run. These two functions run the production mint with the
//! caller's RNG instead, so a bench can pass a seeded one and measure the same
//! instructions every time.
//!
//! This is not an API: each function runs the mint production runs inside
//! `crate::rng::with_os_rng`, re-exported, with no second code path. The feature is
//! off in every shipped build (server cdylib, UniFFI, Tauri) and nothing in the crate
//! depends on it.

use hpke::rand_core::CryptoRng;

use crate::device_keys::DeviceSecrets;
use crate::errors::CryptoError;
use crate::group_keys::{GroupRef, Keyring};
use crate::hub_context::HubContext;
use crate::sealed::Recipient;
use crate::thread_key::{self, Generation, MintedGeneration1};

/// [`thread_key::mint_generation_1`] with the keypair and seal randomness from `rng`.
pub fn mint_generation_1<R: CryptoRng>(
    ctx: &HubContext,
    thread: &str,
    format: u32,
    readers: &[Recipient],
    rng: &mut R,
) -> Result<MintedGeneration1, CryptoError> {
    thread_key::mint_generation_1_with_rng(ctx, thread, format, readers, rng)
}

/// [`Keyring::mint_thread`] with the keypair and seal randomness from `rng`.
#[allow(clippy::too_many_arguments)]
pub fn mint_thread<R: CryptoRng>(
    keyring: &mut Keyring,
    device: &DeviceSecrets,
    signer_user: &str,
    hub: &str,
    thread: &str,
    gen: u32,
    readers: &[GroupRef],
    rng: &mut R,
) -> Result<Generation, CryptoError> {
    keyring.mint_thread_with_rng(device, signer_user, hub, thread, gen, readers, rng)
}
