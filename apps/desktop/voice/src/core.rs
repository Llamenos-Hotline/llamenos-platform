//! The liblinphone core on its own pump thread (plan Task 3).
//!
//! liblinphone is pump-driven: `linphone_core_iterate` on a ~20 ms cadence, and
//! ALL core interaction on that one thread. Commands are posted to it over a
//! channel and executed only there, never on the caller's (IPC) thread
//! (spec §3.1). Callbacks fire inside `iterate` or inside a command, on the
//! same thread, so their state lives in a thread-local the pump owns.

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::CString;
use std::os::raw::c_char;
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::time::Duration;

use llamenos_voice_sys::ffi;

use crate::account::{apply_registration, cstr_opt};
use crate::events::*;
use crate::offer::answerable_dtls_offer;
use crate::register::{SipRegistrationParams, APP_CALL_ID_HEADER};
use crate::VoiceError;

const ITERATE_INTERVAL: Duration = Duration::from_millis(20);

/// How long running streams may stay unencrypted while the DTLS handshake
/// completes. liblinphone reports StreamsRunning BEFORE the handshake
/// finishes (measured at Tier 2: the negotiated params read `None` there),
/// so the check waits for `call_encryption_changed` — bounded, never open-ended.
const DTLS_HANDSHAKE_DEADLINE: Duration = Duration::from_secs(10);

/// liblinphone's factory (data dir, config dir, resources dir, logging) is a
/// process-global singleton, so two cores in one process share — and race on —
/// all of it. There is also exactly one registration per device by design
/// (spec §5.3). One live core per process, enforced here.
static CORE_LIVE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// liblinphone's LC_SIP_TRANSPORT_DONTBIND: usable for outbound connections,
/// binds no listening socket. 0 turns a transport off entirely.
const SIP_TRANSPORT_DONTBIND: i32 = -2;
const SIP_TRANSPORT_DISABLED: i32 = 0;

/// The codecs the PBX endpoint is provisioned for (iOS precedent): Opus and
/// G.711 µ-law. Everything else is disabled so nothing is negotiated that the
/// edge was never tested with.
const ENABLED_CODECS: [&str; 2] = ["opus", "PCMU"];

pub type EventSink = Arc<dyn Fn(VoiceEvent) + Send + Sync>;

pub struct VoiceConfig {
    /// App-owned directory liblinphone's factory `data_dir`/`config_dir` point
    /// at (created 0700), so anything it would write lands somewhere we chose
    /// instead of the ambient `~/.local/share/linphone` (iOS
    /// `prepareStateDirectory()`). It is NOT a config path: the core is created
    /// with config path NULL and no `linphonerc` is ever written anywhere.
    pub state_dir: PathBuf,
    /// The SDK's `share/` directory (belr grammars, sounds). Required: a core
    /// created without its belr grammars is a `bctbx-fatal` process abort, and
    /// liblinphone does not find them by itself (measured — the Task 1 spike
    /// and this crate's first test run both hit it).
    pub resources_dir: PathBuf,
    /// Mediastreamer2's dynamically loaded filters (WebRTC AEC; WASAPI on Windows).
    /// The SDK's compiled-in default points at the build machine and is never used.
    pub plugins_dir: PathBuf,
    /// Sink for everything the stack reports. Called on the pump thread;
    /// implementations must not block (the shell forwards to `AppHandle::emit`).
    pub on_event: EventSink,
}

impl VoiceConfig {
    pub fn new(
        state_dir: PathBuf,
        resources_dir: PathBuf,
        plugins_dir: PathBuf,
        on_event: EventSink,
    ) -> Self {
        Self {
            state_dir,
            resources_dir,
            plugins_dir,
            on_event,
        }
    }

    /// For this crate's tests and the Tier 2 harness: the vendored SDK's own
    /// `share/` and mediastreamer2 plugin directories, as the build found them.
    pub fn with_vendored_resources(state_dir: PathBuf, on_event: EventSink) -> Self {
        Self::new(
            state_dir,
            PathBuf::from(env!("LLAMENOS_VOICE_SDK_SHARE")),
            PathBuf::from(env!("LLAMENOS_VOICE_SDK_PLUGINS")),
            on_event,
        )
    }
}

/// Everything the pump thread can be asked to do.
///
/// NO `#[derive(Debug)]`: `Register` carries the SIP password. The manual
/// impl prints it as `Register(<redacted>)`.
pub enum VoiceCommand {
    Register(SipRegistrationParams),
    /// Clears accounts (REGISTER Expires: 0) AND auth info, so a locked or
    /// clocked-out desktop's core stops holding the SIP password and TURN
    /// credential in memory (iOS `releaseAuthInfo`).
    UnregisterAll,
    Answer(String),
    Decline(String),
    Hangup(String),
    SetMuted {
        call_id: String,
        muted: bool,
    },
    SelectAudioDevice {
        kind: DeviceKind,
        id: String,
    },
    ListAudioDevices(Sender<AudioDevices>),
    /// Test harness only (examples/sip_e2e.rs): file-backed audio instead of
    /// sound cards — `play` is sent as the microphone, what arrives is
    /// recorded to `record`.
    #[cfg(feature = "e2e")]
    UseAudioFiles {
        play: PathBuf,
        record: PathBuf,
    },
    /// Test harness only: originate a call to the harness's echo target. The
    /// product places no outbound calls (spec §2); this exists so Tier 2 can
    /// measure the media path in both directions with one endpoint.
    #[cfg(feature = "e2e")]
    PlaceTestCall {
        uri: String,
    },
    /// Test harness only: ICE may pair ONLY relay candidates, so a call's media
    /// provably crosses the TURN relay (the UDP-blocked / symmetric-NAT case).
    #[cfg(feature = "e2e")]
    ForceIceRelay,
    /// Test harness only: the receive/send counters of a call's audio stream.
    #[cfg(feature = "e2e")]
    AudioStats {
        call_id: String,
        reply: Sender<Option<crate::AudioStats>>,
    },
    #[cfg(test)]
    RunOnPump(Box<dyn FnOnce(*mut ffi::LinphoneCore) + Send>),
}

impl std::fmt::Debug for VoiceCommand {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Register(_) => f.write_str("Register(<redacted>)"),
            Self::UnregisterAll => f.write_str("UnregisterAll"),
            Self::Answer(id) => write!(f, "Answer({id})"),
            Self::Decline(id) => write!(f, "Decline({id})"),
            Self::Hangup(id) => write!(f, "Hangup({id})"),
            Self::SetMuted { call_id, muted } => write!(f, "SetMuted({call_id}, {muted})"),
            Self::SelectAudioDevice { kind, id } => write!(f, "SelectAudioDevice({kind:?}, {id})"),
            Self::ListAudioDevices(_) => f.write_str("ListAudioDevices"),
            #[cfg(feature = "e2e")]
            Self::UseAudioFiles { .. } => f.write_str("UseAudioFiles"),
            #[cfg(feature = "e2e")]
            Self::PlaceTestCall { uri } => write!(f, "PlaceTestCall({uri})"),
            #[cfg(feature = "e2e")]
            Self::ForceIceRelay => f.write_str("ForceIceRelay"),
            #[cfg(feature = "e2e")]
            Self::AudioStats { call_id, .. } => write!(f, "AudioStats({call_id})"),
            #[cfg(test)]
            Self::RunOnPump(_) => f.write_str("RunOnPump"),
        }
    }
}

pub struct VoiceCore {
    cmd_tx: Option<Sender<VoiceCommand>>,
    pump: Option<std::thread::JoinHandle<()>>,
}

/// A cheap, cloneable way to post to the pump without holding the
/// [`VoiceCore`] (which owns the pump's lifetime). The shell gives one to its
/// IPC handlers, so a handler waiting on the pump never holds the lock the
/// pump's event sink needs.
#[derive(Clone)]
pub struct VoiceHandle {
    cmd_tx: Sender<VoiceCommand>,
}

impl VoiceHandle {
    /// Non-blocking, from any thread. The outcome arrives as a [`VoiceEvent`].
    pub fn post(&self, cmd: VoiceCommand) {
        if self.cmd_tx.send(cmd).is_err() {
            eprintln!("llamenos-voice: command dropped, pump thread has exited");
        }
    }

    /// Enumerate audio devices, answered by the pump within `timeout`.
    pub fn list_audio_devices(&self, timeout: Duration) -> Result<AudioDevices, VoiceError> {
        let (tx, rx) = channel();
        self.post(VoiceCommand::ListAudioDevices(tx));
        rx.recv_timeout(timeout).map_err(|_| VoiceError::PumpDied)
    }
}

/// One call the pump is tracking. The `LinphoneCall` is ref'd while held.
struct CallSlot {
    call: *mut ffi::LinphoneCall,
    app_call_id: Option<String>,
    state: CallState,
    muted: bool,
    media_path: Option<MediaPath>,
    /// liblinphone confirmed DTLS-SRTP keyed the media (`call_encryption_changed`).
    encrypted: bool,
    /// When streams started running. A call is only reported Active once its
    /// media is ALSO encrypted; one still unencrypted at
    /// `DTLS_HANDSHAKE_DEADLINE` past this is hung up (fail closed, spec §4.2).
    streams_running_at: Option<std::time::Instant>,
}

struct PumpCtx {
    on_event: EventSink,
    calls: HashMap<String, CallSlot>,
    /// The harness's own test call (e2e only), until its first state callback
    /// names its Call-ID — liblinphone has not assigned one when `invite` returns.
    #[cfg(feature = "e2e")]
    pending_test_call: Option<*mut ffi::LinphoneCall>,
}

thread_local! {
    /// Owned by the pump thread. Every borrow is short and never held across
    /// a call INTO liblinphone (which may re-enter a callback).
    static CTX: RefCell<Option<PumpCtx>> = const { RefCell::new(None) };
}

fn emit(ev: VoiceEvent) {
    let sink = CTX.with(|c| c.borrow().as_ref().map(|c| c.on_event.clone()));
    if let Some(sink) = sink {
        sink(ev);
    }
}

impl VoiceCore {
    /// A cloneable poster to this core's pump, until shutdown.
    pub fn handle(&self) -> Option<VoiceHandle> {
        self.cmd_tx
            .as_ref()
            .map(|tx| VoiceHandle { cmd_tx: tx.clone() })
    }

    pub fn start(config: VoiceConfig) -> Result<Self, VoiceError> {
        use std::sync::atomic::Ordering;
        if CORE_LIVE
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err(VoiceError::AlreadyRunning);
        }
        let started = Self::start_inner(config);
        if started.is_err() {
            CORE_LIVE.store(false, Ordering::Release);
        }
        started
    }

    fn start_inner(config: VoiceConfig) -> Result<Self, VoiceError> {
        std::fs::create_dir_all(&config.state_dir).map_err(VoiceError::Io)?;
        restrict_to_owner(&config.state_dir)?;

        let (cmd_tx, cmd_rx) = channel::<VoiceCommand>();
        let (ready_tx, ready_rx) = channel::<Result<(), VoiceError>>();
        let pump = std::thread::Builder::new()
            .name("llamenos-voice-pump".into())
            .spawn(move || pump_main(config, cmd_rx, ready_tx))
            .map_err(VoiceError::Io)?;
        match ready_rx.recv() {
            Ok(Ok(())) => Ok(Self {
                cmd_tx: Some(cmd_tx),
                pump: Some(pump),
            }),
            Ok(Err(e)) => {
                let _ = pump.join();
                Err(e)
            }
            Err(_) => {
                let _ = pump.join();
                Err(VoiceError::PumpDied)
            }
        }
    }

    /// Non-blocking, from any thread. The outcome arrives as a [`VoiceEvent`].
    pub fn post(&self, cmd: VoiceCommand) {
        if let Some(tx) = &self.cmd_tx {
            if tx.send(cmd).is_err() {
                // The pump is gone; there is no one left to tell but the log.
                eprintln!("llamenos-voice: command dropped, pump thread has exited");
            }
        }
    }

    /// Enumerate audio devices. The only synchronous query in the surface: it
    /// is posted to the pump and answered there, bounded by `timeout`.
    pub fn list_audio_devices(&self, timeout: Duration) -> Result<AudioDevices, VoiceError> {
        let (tx, rx) = channel();
        self.post(VoiceCommand::ListAudioDevices(tx));
        rx.recv_timeout(timeout).map_err(|_| VoiceError::PumpDied)
    }

    /// Unregister, clear the in-memory credential, stop the core, join the pump.
    pub fn shutdown(mut self) {
        self.stop();
    }

    fn stop(&mut self) {
        if let Some(tx) = self.cmd_tx.take() {
            let _ = tx.send(VoiceCommand::UnregisterAll);
            // Dropping the Sender is the exit signal: `Disconnected` with an
            // empty queue ends the pump loop.
        }
        if let Some(pump) = self.pump.take() {
            let _ = pump.join();
            CORE_LIVE.store(false, std::sync::atomic::Ordering::Release);
        }
    }

    /// Block until every command posted before this one has executed.
    #[cfg(test)]
    pub(crate) fn sync_for_test(&self) {
        let (tx, rx) = channel();
        self.post(VoiceCommand::RunOnPump(Box::new(move |_| {
            let _ = tx.send(());
        })));
        rx.recv_timeout(Duration::from_secs(10))
            .expect("pump answered");
    }

    /// How many accounts and auth-info records (the SIP password and the TURN
    /// credential live in the latter) the core holds right now.
    #[cfg(test)]
    pub(crate) fn credential_footprint_for_test(&self) -> CredentialFootprint {
        let (tx, rx) = channel();
        self.post(VoiceCommand::RunOnPump(Box::new(move |core| unsafe {
            let count = |mut it: *const ffi::bctbx_list_t| {
                let mut n = 0;
                while !it.is_null() {
                    n += 1;
                    it = (*it).next;
                }
                n
            };
            let _ = tx.send(CredentialFootprint {
                accounts: count(ffi::linphone_core_get_account_list(core)),
                auth_infos: count(ffi::linphone_core_get_auth_info_list(core)),
            });
        })));
        rx.recv_timeout(Duration::from_secs(10))
            .expect("pump answered")
    }

    /// Apply `params` on the pump and read back what liblinphone was actually
    /// configured with (no network involved: account params are inspectable
    /// before any REGISTER completes).
    #[cfg(test)]
    pub(crate) fn account_snapshot_for_test(
        &self,
        params: SipRegistrationParams,
    ) -> Result<AccountSnapshot, String> {
        let (tx, rx) = channel();
        self.post(VoiceCommand::RunOnPump(Box::new(move |core| unsafe {
            let result =
                apply_registration(core, &params)
                    .map_err(|e| e.to_string())
                    .map(|()| {
                        let account = ffi::linphone_core_get_default_account(core);
                        let p = ffi::linphone_account_get_params(account);
                        let nat = ffi::linphone_account_params_get_nat_policy(p);
                        let mut accounts = 0;
                        let mut it = ffi::linphone_core_get_account_list(core);
                        while !it.is_null() {
                            accounts += 1;
                            it = (*it).next;
                        }
                        AccountSnapshot {
                            transport: ffi::linphone_account_params_get_transport(p),
                            expires: ffi::linphone_account_params_get_expires(p),
                            media_encryption: ffi::linphone_core_get_media_encryption(core),
                            media_encryption_mandatory:
                                ffi::linphone_core_is_media_encryption_mandatory(core) != 0,
                            ice_enabled: !nat.is_null()
                                && ffi::linphone_nat_policy_ice_enabled(nat) != 0,
                            turn_enabled: !nat.is_null()
                                && ffi::linphone_nat_policy_turn_enabled(nat) != 0,
                            stun_server: if nat.is_null() {
                                None
                            } else {
                                cstr_opt(ffi::linphone_nat_policy_get_stun_server(nat))
                            },
                            accounts,
                        }
                    });
            let _ = tx.send(result);
        })));
        rx.recv_timeout(Duration::from_secs(10))
            .map_err(|e| e.to_string())?
    }
}

impl Drop for VoiceCore {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct CredentialFootprint {
    pub accounts: usize,
    pub auth_infos: usize,
}

#[cfg(test)]
#[derive(Debug)]
pub(crate) struct AccountSnapshot {
    pub transport: ffi::LinphoneTransportType,
    pub expires: i32,
    pub media_encryption: ffi::LinphoneMediaEncryption,
    pub media_encryption_mandatory: bool,
    pub ice_enabled: bool,
    pub turn_enabled: bool,
    pub stun_server: Option<String>,
    pub accounts: usize,
}

#[cfg(unix)]
fn restrict_to_owner(dir: &std::path::Path) -> Result<(), VoiceError> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).map_err(VoiceError::Io)
}

#[cfg(not(unix))]
fn restrict_to_owner(_dir: &std::path::Path) -> Result<(), VoiceError> {
    // Windows: the directory lives under the user's own AppData, whose ACL
    // already excludes other users.
    Ok(())
}

fn path_c(p: &std::path::Path) -> Result<CString, VoiceError> {
    CString::new(p.to_string_lossy().into_owned())
        .map_err(|_| VoiceError::Policy("path contains a NUL byte".into()))
}

fn pump_main(
    config: VoiceConfig,
    cmd_rx: Receiver<VoiceCommand>,
    ready_tx: Sender<Result<(), VoiceError>>,
) {
    let core = match unsafe { create_core(&config) } {
        Ok(core) => core,
        Err(e) => {
            let _ = ready_tx.send(Err(e));
            return;
        }
    };
    CTX.with(|c| {
        *c.borrow_mut() = Some(PumpCtx {
            on_event: config.on_event.clone(),
            calls: HashMap::new(),
            #[cfg(feature = "e2e")]
            pending_test_call: None,
        })
    });
    let _ = ready_tx.send(Ok(()));

    loop {
        // Wait up to one iterate interval for a command, then drain the rest.
        let mut disconnected = false;
        match cmd_rx.recv_timeout(ITERATE_INTERVAL) {
            Ok(cmd) => unsafe { dispatch(core, cmd) },
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => disconnected = true,
        }
        while !disconnected {
            match cmd_rx.try_recv() {
                Ok(cmd) => unsafe { dispatch(core, cmd) },
                Err(std::sync::mpsc::TryRecvError::Empty) => break,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => disconnected = true,
            }
        }
        if disconnected {
            unsafe { teardown(core) };
            return;
        }
        unsafe {
            ffi::linphone_core_iterate(core);
            enforce_dtls_deadline();
            refresh_media_paths();
        }
    }
}

#[cfg(feature = "e2e")]
unsafe extern "C" fn discard_default_log(
    _domain: *const c_char,
    _level: ffi::BctbxLogLevel,
    _fmt: *const c_char,
    _args: *mut ffi::__va_list_tag,
) {
}

#[cfg(feature = "e2e")]
unsafe extern "C" fn e2e_media_log(
    _service: *mut ffi::LinphoneLoggingService,
    domain: *const c_char,
    _level: ffi::LinphoneLogLevel,
    message: *const c_char,
) {
    let Some(message) = cstr_opt(message) else {
        return;
    };
    let domain = cstr_opt(domain).unwrap_or_default();
    if matches!(domain.as_str(), "mediastreamer" | "ortp")
        || ["libmswebrtc", "MSWebRTCAEC", "libmswasapi", "MSWASAPI"]
            .iter()
            .any(|needle| message.contains(needle))
    {
        println!("SIP_E2E_MEDIA_LOG domain={domain} message={message}");
    }
}

/// Tier 2 needs media-graph evidence, while belle-sip's Message level contains
/// SIP credentials. Discard the default handler and forward only media-domain
/// lines and named dynamic filters from the formatted logging callback.
#[cfg(feature = "e2e")]
unsafe fn configure_e2e_media_logging(factory: *mut ffi::LinphoneFactory) {
    ffi::linphone_core_set_log_handler(Some(discard_default_log));
    let service = ffi::linphone_logging_service_get();
    let cbs = ffi::linphone_factory_create_logging_service_cbs(factory);
    ffi::linphone_logging_service_cbs_set_log_message_written(cbs, Some(e2e_media_log));
    ffi::linphone_logging_service_add_callbacks(service, cbs);
    ffi::linphone_logging_service_cbs_unref(cbs);
    let mask = ffi::LinphoneLogLevel::LinphoneLogLevelMessage.0
        | ffi::LinphoneLogLevel::LinphoneLogLevelWarning.0
        | ffi::LinphoneLogLevel::LinphoneLogLevelError.0
        | ffi::LinphoneLogLevel::LinphoneLogLevelFatal.0;
    ffi::linphone_logging_service_set_log_level_mask(service, mask as std::os::raw::c_uint);
}

unsafe fn create_core(config: &VoiceConfig) -> Result<*mut ffi::LinphoneCore, VoiceError> {
    // Log mask FIRST, before anything can log: belle-sip prints whole SIP
    // messages (From/To/Contact — the caller) at Message level and below
    // (iOS `quietLogMask`). Never raised in a product build; the e2e feature
    // replaces this with a selective media-only callback below.
    //
    // The mask parameter is C `unsigned int`, but a bindgen enum newtype holds
    // the C enum's underlying type, which is target-defined: `unsigned int`
    // under GCC/Clang on Linux, always `int` under MSVC. The bits are small and
    // positive, so the conversion is exact on every target.
    let quiet = ffi::LinphoneLogLevel::LinphoneLogLevelError.0
        | ffi::LinphoneLogLevel::LinphoneLogLevelFatal.0;
    ffi::linphone_logging_service_set_log_level_mask(
        ffi::linphone_logging_service_get(),
        quiet as std::os::raw::c_uint,
    );

    let factory = ffi::linphone_factory_get();
    #[cfg(feature = "e2e")]
    configure_e2e_media_logging(factory);
    // The compiled-in stores follow the factory dirs, NOT the config path.
    let dir = path_c(&config.state_dir)?;
    ffi::linphone_factory_set_data_dir(factory, dir.as_ptr());
    ffi::linphone_factory_set_config_dir(factory, dir.as_ptr());
    if !config.resources_dir.join("belr/grammars").is_dir() {
        return Err(VoiceError::Policy(format!(
            "liblinphone resources missing: no belr/grammars under {}",
            config.resources_dir.display()
        )));
    }
    let res = path_c(&config.resources_dir)?;
    ffi::linphone_factory_set_top_resources_dir(factory, res.as_ptr());
    if !config.plugins_dir.is_dir() {
        return Err(VoiceError::Policy(format!(
            "mediastreamer2 plugins missing: no plugin directory at {}",
            config.plugins_dir.display()
        )));
    }
    let plugins = path_c(&config.plugins_dir)?;
    ffi::linphone_factory_set_msplugins_dir(factory, plugins.as_ptr());

    // NO CONFIG PATH (plan Global Constraints; finding on PR #1798). With a
    // NULL config path liblinphone holds its config — including the auth-info
    // and NAT-policy sections the SIP password and TURN credential land in —
    // in memory only, so a crash, SIGKILL, force-quit or power loss leaves no
    // file to find. Same call shape as iOS and Android.
    let core = ffi::linphone_factory_create_core_3(
        factory,
        std::ptr::null(),
        std::ptr::null(),
        std::ptr::null_mut(),
    );
    if core.is_null() {
        return Err(VoiceError::CoreCreate);
    }
    let aec = CString::new("MSWebRTCAEC").expect("static filter name");
    if ffi::linphone_core_is_media_filter_supported(core, aec.as_ptr()) == 0 {
        ffi::linphone_core_unref(core);
        return Err(VoiceError::Policy(format!(
            "libmswebrtc did not register MSWebRTCAEC from {}",
            config.plugins_dir.display()
        )));
    }
    ffi::linphone_core_set_echo_canceller_filter_name(core, aec.as_ptr());
    ffi::linphone_core_enable_echo_cancellation(core, 1);

    // Hygiene defaults (spec §7.3) — liblinphone violates each by default.
    // All set BEFORE start: the stores are opened during start.
    //   No database at all: no call history, no friends, no chat store — so
    //   no caller SIP URI is ever written to a local SQLite file.
    ffi::linphone_core_enable_database(core, 0);
    //   LIME X3DH is liblinphone's own messaging E2EE: an enabled engine
    //   generates and persists an identity we neither use nor rotate.
    ffi::linphone_core_enable_lime_x3dh(core, 0);
    //   One call at a time.
    ffi::linphone_core_set_max_calls(core, 1);
    //   TLS signalling only, and no listening socket: UDP/TCP are off entirely
    //   so a server-supplied `transport` can never put the dialog in cleartext.
    let transports = ffi::linphone_factory_create_transports(factory);
    ffi::linphone_transports_set_udp_port(transports, SIP_TRANSPORT_DISABLED);
    ffi::linphone_transports_set_tcp_port(transports, SIP_TRANSPORT_DISABLED);
    ffi::linphone_transports_set_dtls_port(transports, SIP_TRANSPORT_DISABLED);
    ffi::linphone_transports_set_tls_port(transports, SIP_TRANSPORT_DONTBIND);
    let transports_ok = ffi::linphone_core_set_transports(core, transports) == 0;
    ffi::linphone_transports_unref(transports);
    //   Certificate verification on, hostname included. Nothing turns it off.
    ffi::linphone_core_verify_server_certificates(core, 1);
    ffi::linphone_core_verify_server_cn(core, 1);
    //   DTLS-SRTP, mandatory (spec §4.2): never an unencrypted fallback.
    let menc = ffi::LinphoneMediaEncryption::LinphoneMediaEncryptionDTLS;
    let menc_ok = ffi::linphone_core_media_encryption_supported(core, menc) != 0
        && ffi::linphone_core_set_media_encryption(core, menc) == 0;
    ffi::linphone_core_set_media_encryption_mandatory(core, 1);
    if !transports_ok || !menc_ok {
        ffi::linphone_core_unref(core);
        return Err(VoiceError::Policy(if menc_ok {
            "liblinphone refused the TLS-only transport set".into()
        } else {
            "this liblinphone build cannot do DTLS-SRTP".into()
        }));
    }
    restrict_codecs(core);

    let cbs = ffi::linphone_factory_create_core_cbs(factory);
    ffi::linphone_core_cbs_set_account_registration_state_changed(
        cbs,
        Some(on_registration_state_changed),
    );
    ffi::linphone_core_cbs_set_call_state_changed(cbs, Some(on_call_state_changed));
    ffi::linphone_core_cbs_set_call_encryption_changed(cbs, Some(on_call_encryption_changed));
    ffi::linphone_core_add_callbacks(core, cbs);
    ffi::linphone_core_cbs_unref(cbs);

    let started = ffi::linphone_core_start(core);
    if started != 0 {
        ffi::linphone_core_unref(core);
        return Err(VoiceError::CoreStart(started));
    }
    #[cfg(windows)]
    select_wasapi_defaults(core);
    Ok(core)
}

/// Prefer the dynamically loaded WASAPI devices over the legacy MME (winsnd)
/// devices whenever Windows exposes them. Headless Windows runners may expose
/// no endpoints; filter registration is still checked by the artifact gate.
#[cfg(windows)]
unsafe fn select_wasapi_defaults(core: *mut ffi::LinphoneCore) {
    let devices = list_audio_devices(core);
    for (kind, candidates) in [
        (DeviceKind::Input, devices.input),
        (DeviceKind::Output, devices.output),
    ] {
        if let Some(device) = candidates
            .iter()
            .find(|device| device.id.to_ascii_uppercase().starts_with("WASAPI"))
        {
            select_audio_device(core, kind, &device.id);
        }
    }
}

unsafe fn restrict_codecs(core: *mut ffi::LinphoneCore) {
    let list = ffi::linphone_core_get_audio_payload_types(core);
    let mut it = list;
    while !it.is_null() {
        let pt = (*it).data as *mut ffi::LinphonePayloadType;
        let mime = cstr_opt(ffi::linphone_payload_type_get_mime_type(pt)).unwrap_or_default();
        ffi::linphone_payload_type_enable(
            pt,
            ENABLED_CODECS.iter().any(|c| c.eq_ignore_ascii_case(&mime)) as u8,
        );
        it = (*it).next;
    }
    ffi::bctbx_list_free_with_data(list, Some(payload_type_unref));
}

unsafe extern "C" fn payload_type_unref(p: *mut std::ffi::c_void) {
    ffi::linphone_payload_type_unref(p as *mut ffi::LinphonePayloadType);
}

unsafe fn teardown(core: *mut ffi::LinphoneCore) {
    // Drop the in-memory copies of the credential before the core goes:
    // accounts first (REGISTER Expires: 0), then auth info. There is
    // deliberately no file removal — no config file exists to remove.
    ffi::linphone_core_terminate_all_calls(core);
    unregister_all(core);
    ffi::linphone_core_stop(core);
    let slots: Vec<CallSlot> = CTX.with(|c| {
        c.borrow_mut()
            .take()
            .map(|ctx| ctx.calls.into_values().collect())
            .unwrap_or_default()
    });
    for slot in slots {
        ffi::linphone_call_unref(slot.call);
    }
    ffi::linphone_core_unref(core);
}

unsafe fn unregister_all(core: *mut ffi::LinphoneCore) {
    ffi::linphone_core_clear_accounts(core);
    ffi::linphone_core_clear_all_auth_info(core);
}

fn call_ptr(call_id: &str) -> Option<*mut ffi::LinphoneCall> {
    CTX.with(|c| {
        c.borrow()
            .as_ref()
            .and_then(|ctx| ctx.calls.get(call_id).map(|s| s.call))
    })
}

fn unknown_call(call_id: &str) {
    emit(VoiceEvent::Error(format!(
        "no call {call_id} on this device"
    )));
}

unsafe fn dispatch(core: *mut ffi::LinphoneCore, cmd: VoiceCommand) {
    match cmd {
        VoiceCommand::Register(params) => {
            // `params` (and with it the Zeroizing password and TURN credential)
            // is dropped — and cleared — at the end of this arm on every path.
            if let Err(e) = apply_registration(core, &params) {
                emit(VoiceEvent::Registration(RegistrationEvent {
                    state: RegistrationState::Failed,
                    reason: Some(e.to_string()),
                    rejected_by_registrar: false,
                }));
            }
        }
        VoiceCommand::UnregisterAll => unregister_all(core),
        VoiceCommand::Answer(id) => match call_ptr(&id) {
            Some(call) => {
                // Refuse, before any 200 OK exists, an offer liblinphone would
                // answer with no fingerprint (#3181). A 488 tells the PBX why;
                // the DTLS deadline is only the backstop behind this.
                if let Err(why) = answerable_dtls_offer(
                    remote_media_attribute(call, "setup").as_deref(),
                    remote_media_attribute(call, "fingerprint").as_deref(),
                ) {
                    // The reason first: the decline ends the call synchronously
                    // (state End fires inside it), and a reason that arrived
                    // after `Ended` would land on a call already closed.
                    if set_slot_state(&id, CallState::Error) {
                        emit(VoiceEvent::Call(call_event(
                            &id,
                            CallState::Error,
                            Some(why),
                        )));
                    }
                    ffi::linphone_call_decline(
                        call,
                        ffi::LinphoneReason::LinphoneReasonNotAcceptable,
                    );
                    return;
                }
                let params = ffi::linphone_core_create_call_params(core, call);
                // The core-level mandatory DTLS applies; restating it on the
                // answer's params means no per-call default can weaken it.
                ffi::linphone_call_params_set_media_encryption(
                    params,
                    ffi::LinphoneMediaEncryption::LinphoneMediaEncryptionDTLS,
                );
                ffi::linphone_call_params_enable_mandatory_media_encryption(params, 1);
                let rc = ffi::linphone_call_accept_with_params(call, params);
                ffi::linphone_call_params_unref(params);
                if rc != 0 {
                    emit(VoiceEvent::Call(call_event(
                        &id,
                        CallState::Error,
                        Some(format!("answer refused ({rc})")),
                    )));
                }
            }
            None => unknown_call(&id),
        },
        VoiceCommand::Decline(id) => match call_ptr(&id) {
            Some(call) => {
                ffi::linphone_call_decline(call, ffi::LinphoneReason::LinphoneReasonDeclined);
            }
            None => unknown_call(&id),
        },
        VoiceCommand::Hangup(id) => match call_ptr(&id) {
            Some(call) => {
                ffi::linphone_call_terminate(call);
            }
            None => unknown_call(&id),
        },
        VoiceCommand::SetMuted { call_id, muted } => match call_ptr(&call_id) {
            Some(call) => {
                ffi::linphone_call_set_microphone_muted(call, muted as u8);
                let actual = ffi::linphone_call_get_microphone_muted(call) != 0;
                let state = CTX.with(|c| {
                    c.borrow_mut()
                        .as_mut()
                        .and_then(|ctx| ctx.calls.get_mut(&call_id))
                        .map(|s| {
                            s.muted = actual;
                            s.state
                        })
                });
                if let Some(state) = state {
                    emit(VoiceEvent::Call(call_event(&call_id, state, None)));
                }
            }
            None => unknown_call(&call_id),
        },
        VoiceCommand::SelectAudioDevice { kind, id } => {
            if !select_audio_device(core, kind, &id) {
                emit(VoiceEvent::Error(format!("no {kind:?} audio device {id}")));
            }
        }
        VoiceCommand::ListAudioDevices(reply) => {
            let _ = reply.send(list_audio_devices(core));
        }
        #[cfg(feature = "e2e")]
        VoiceCommand::UseAudioFiles { play, record } => {
            let (Ok(play), Ok(record)) = (path_c(&play), path_c(&record)) else {
                emit(VoiceEvent::Error(
                    "audio file path contains a NUL byte".into(),
                ));
                return;
            };
            ffi::linphone_core_set_use_files(core, 1);
            ffi::linphone_core_set_play_file(core, play.as_ptr());
            ffi::linphone_core_set_record_file(core, record.as_ptr());
        }
        #[cfg(feature = "e2e")]
        VoiceCommand::PlaceTestCall { uri } => {
            let Ok(uri_c) = CString::new(uri) else {
                emit(VoiceEvent::Error(
                    "test call URI contains a NUL byte".into(),
                ));
                return;
            };
            let call = ffi::linphone_core_invite(core, uri_c.as_ptr());
            if call.is_null() {
                emit(VoiceEvent::Error(
                    "liblinphone refused the test call".into(),
                ));
                return;
            }
            ffi::linphone_call_ref(call);
            CTX.with(|c| {
                if let Some(ctx) = c.borrow_mut().as_mut() {
                    ctx.pending_test_call = Some(call);
                }
            });
        }
        #[cfg(feature = "e2e")]
        VoiceCommand::ForceIceRelay => ffi::linphone_core_enable_forced_ice_relay(core, 1),
        #[cfg(feature = "e2e")]
        VoiceCommand::AudioStats { call_id, reply } => {
            let stats = call_ptr(&call_id).and_then(|call| crate::stats::audio_stats(call));
            let _ = reply.send(stats);
        }
        #[cfg(test)]
        VoiceCommand::RunOnPump(f) => f(core),
    }
}

/// Every `bctbx_list_t` of `LinphoneAudioDevice*`, walked and released.
unsafe fn with_audio_devices<T>(
    core: *mut ffi::LinphoneCore,
    f: impl FnOnce(&[*mut ffi::LinphoneAudioDevice]) -> T,
) -> T {
    let list = ffi::linphone_core_get_extended_audio_devices(core);
    let mut devices = Vec::new();
    let mut it = list;
    while !it.is_null() {
        devices.push((*it).data as *mut ffi::LinphoneAudioDevice);
        it = (*it).next;
    }
    let out = f(&devices);
    ffi::bctbx_list_free_with_data(list, Some(audio_device_unref));
    out
}

unsafe extern "C" fn audio_device_unref(p: *mut std::ffi::c_void) {
    ffi::linphone_audio_device_unref(p as *mut ffi::LinphoneAudioDevice);
}

/// Kept in the enum's own newtype: its inner integer is the C enum's underlying
/// type, which is `unsigned int` on Linux and `int` under MSVC, so a bare
/// `u32` here compiles on one desktop target and not the other.
fn capability(kind: DeviceKind) -> ffi::LinphoneAudioDeviceCapabilities {
    match kind {
        DeviceKind::Input => {
            ffi::LinphoneAudioDeviceCapabilities::LinphoneAudioDeviceCapabilityRecord
        }
        DeviceKind::Output => {
            ffi::LinphoneAudioDeviceCapabilities::LinphoneAudioDeviceCapabilityPlay
        }
    }
}

fn has_capability(caps: ffi::LinphoneAudioDeviceCapabilities, kind: DeviceKind) -> bool {
    caps.0 & capability(kind).0 != 0
}

unsafe fn device_id(d: *const ffi::LinphoneAudioDevice) -> String {
    cstr_opt(ffi::linphone_audio_device_get_id(d)).unwrap_or_default()
}

unsafe fn list_audio_devices(core: *mut ffi::LinphoneCore) -> AudioDevices {
    let current_in = {
        let d = ffi::linphone_core_get_input_audio_device(core);
        (!d.is_null()).then(|| device_id(d))
    };
    let current_out = {
        let d = ffi::linphone_core_get_output_audio_device(core);
        (!d.is_null()).then(|| device_id(d))
    };
    with_audio_devices(core, |devices| {
        let mut out = AudioDevices::default();
        for &d in devices {
            let caps = ffi::linphone_audio_device_get_capabilities(d);
            let id = device_id(d);
            let name = cstr_opt(ffi::linphone_audio_device_get_device_name(d))
                .unwrap_or_else(|| id.clone());
            if has_capability(caps, DeviceKind::Input) {
                out.input.push(AudioDevice {
                    selected: current_in.as_deref() == Some(&id),
                    id: id.clone(),
                    name: name.clone(),
                });
            }
            if has_capability(caps, DeviceKind::Output) {
                out.output.push(AudioDevice {
                    selected: current_out.as_deref() == Some(&id),
                    id,
                    name,
                });
            }
        }
        out
    })
}

unsafe fn select_audio_device(core: *mut ffi::LinphoneCore, kind: DeviceKind, id: &str) -> bool {
    with_audio_devices(core, |devices| {
        let Some(&d) = devices.iter().find(|&&d| {
            device_id(d) == id
                && has_capability(ffi::linphone_audio_device_get_capabilities(d), kind)
        }) else {
            return false;
        };
        match kind {
            DeviceKind::Input => {
                ffi::linphone_core_set_input_audio_device(core, d);
                ffi::linphone_core_set_default_input_audio_device(core, d);
            }
            DeviceKind::Output => {
                ffi::linphone_core_set_output_audio_device(core, d);
                ffi::linphone_core_set_default_output_audio_device(core, d);
            }
        }
        true
    })
}

fn call_event(call_id: &str, state: CallState, reason: Option<String>) -> CallEvent {
    let (app_call_id, muted, media_path) = CTX.with(|c| {
        c.borrow()
            .as_ref()
            .and_then(|ctx| ctx.calls.get(call_id))
            .map(|s| (s.app_call_id.clone(), s.muted, s.media_path))
            .unwrap_or((None, false, None))
    });
    CallEvent {
        call_id: call_id.to_string(),
        app_call_id,
        state,
        muted,
        media_path,
        reason,
    }
}

unsafe fn sip_call_id(call: *mut ffi::LinphoneCall) -> Option<String> {
    let log = ffi::linphone_call_get_call_log(call);
    if log.is_null() {
        return None;
    }
    cstr_opt(ffi::linphone_call_log_get_call_id(log))
}

unsafe fn media_path_of(call: *mut ffi::LinphoneCall) -> Option<MediaPath> {
    let stats = ffi::linphone_call_get_audio_stats(call);
    if stats.is_null() {
        return None;
    }
    let ice = ffi::linphone_call_stats_get_ice_state(stats);
    ffi::linphone_call_stats_unref(stats);
    match ice {
        ffi::LinphoneIceState::LinphoneIceStateHostConnection => Some(MediaPath::Host),
        ffi::LinphoneIceState::LinphoneIceStateReflexiveConnection => Some(MediaPath::Reflexive),
        ffi::LinphoneIceState::LinphoneIceStateRelayConnection => Some(MediaPath::Relay),
        _ => None,
    }
}

/// ICE may complete after StreamsRunning; re-announce an active call once its
/// media path is known (or changes on an ICE restart).
unsafe fn refresh_media_paths() {
    let active: Vec<(String, *mut ffi::LinphoneCall, Option<MediaPath>)> = CTX.with(|c| {
        c.borrow()
            .as_ref()
            .map(|ctx| {
                ctx.calls
                    .iter()
                    .filter(|(_, s)| s.state == CallState::Active)
                    .map(|(id, s)| (id.clone(), s.call, s.media_path))
                    .collect()
            })
            .unwrap_or_default()
    });
    for (id, call, known) in active {
        let now = media_path_of(call);
        if now.is_some() && now != known {
            CTX.with(|c| {
                if let Some(s) = c
                    .borrow_mut()
                    .as_mut()
                    .and_then(|ctx| ctx.calls.get_mut(&id))
                {
                    s.media_path = now;
                }
            });
            emit(VoiceEvent::Call(call_event(&id, CallState::Active, None)));
        }
    }
}

unsafe extern "C" fn on_registration_state_changed(
    _core: *mut ffi::LinphoneCore,
    account: *mut ffi::LinphoneAccount,
    state: ffi::LinphoneRegistrationState,
    message: *const c_char,
) {
    let mapped = match state {
        ffi::LinphoneRegistrationState::LinphoneRegistrationProgress
        | ffi::LinphoneRegistrationState::LinphoneRegistrationRefreshing => {
            RegistrationState::Registering
        }
        ffi::LinphoneRegistrationState::LinphoneRegistrationOk => RegistrationState::Registered,
        ffi::LinphoneRegistrationState::LinphoneRegistrationCleared => {
            RegistrationState::Unregistered
        }
        ffi::LinphoneRegistrationState::LinphoneRegistrationFailed => RegistrationState::Failed,
        _ => return,
    };
    let rejected_by_registrar = mapped == RegistrationState::Failed
        && !account.is_null()
        && matches!(
            ffi::linphone_account_get_error(account),
            ffi::LinphoneReason::LinphoneReasonUnauthorized
                | ffi::LinphoneReason::LinphoneReasonForbidden
        );
    emit(VoiceEvent::Registration(RegistrationEvent {
        state: mapped,
        reason: cstr_opt(message),
        rejected_by_registrar,
    }));
}

unsafe extern "C" fn on_call_state_changed(
    _core: *mut ffi::LinphoneCore,
    call: *mut ffi::LinphoneCall,
    state: ffi::LinphoneCallState,
    message: *const c_char,
) {
    let id = sip_call_id(call);
    #[cfg(feature = "e2e")]
    println!(
        "SIP_E2E_CALL_STATE state={state:?} direction={:?} has_call_id={}",
        ffi::linphone_call_get_dir(call),
        id.is_some()
    );
    let Some(id) = id else { return };
    let reason = cstr_opt(message).filter(|m| !m.is_empty());
    #[cfg(feature = "e2e")]
    adopt_test_call(call, &id);
    use ffi::LinphoneCallState as S;
    let mapped = match state {
        S::LinphoneCallStateIncomingReceived => {
            // The product places no outbound calls (spec §2); anything that is
            // not inbound is not ours to surface.
            if ffi::linphone_call_get_dir(call) != ffi::LinphoneCallDir::LinphoneCallIncoming {
                return;
            }
            let remote = ffi::linphone_call_get_remote_params(call);
            let header = CString::new(APP_CALL_ID_HEADER).expect("static header name");
            let app_call_id = if remote.is_null() {
                None
            } else {
                cstr_opt(ffi::linphone_call_params_get_custom_header(
                    remote,
                    header.as_ptr(),
                ))
            };
            ffi::linphone_call_ref(call);
            CTX.with(|c| {
                if let Some(ctx) = c.borrow_mut().as_mut() {
                    ctx.calls.insert(
                        id.clone(),
                        CallSlot {
                            call,
                            app_call_id,
                            state: CallState::Incoming,
                            muted: false,
                            media_path: None,
                            encrypted: false,
                            streams_running_at: None,
                        },
                    );
                }
            });
            CallState::Incoming
        }
        S::LinphoneCallStateConnected => CallState::Connecting,
        S::LinphoneCallStateStreamsRunning => {
            let path = media_path_of(call);
            let encrypted = with_slot(&id, |s| {
                s.media_path = path;
                s.streams_running_at
                    .get_or_insert_with(std::time::Instant::now);
                s.encrypted
            });
            // Active only once the media is DTLS-SRTP (on_call_encryption_changed
            // promotes it then); until then the call stays Connecting.
            if encrypted != Some(true) {
                return;
            }
            CallState::Active
        }
        S::LinphoneCallStateError => CallState::Error,
        S::LinphoneCallStateEnd => CallState::Ended,
        S::LinphoneCallStateReleased => {
            let slot = CTX.with(|c| {
                c.borrow_mut()
                    .as_mut()
                    .and_then(|ctx| ctx.calls.remove(&id))
            });
            if let Some(slot) = slot {
                // A call released without passing End/Error (e.g. cancelled
                // while ringing on some paths) still has to leave the UI.
                if !matches!(slot.state, CallState::Ended | CallState::Error) {
                    emit(VoiceEvent::Call(CallEvent {
                        call_id: id.clone(),
                        app_call_id: slot.app_call_id.clone(),
                        state: CallState::Ended,
                        muted: slot.muted,
                        media_path: slot.media_path,
                        reason,
                    }));
                }
                ffi::linphone_call_unref(slot.call);
            }
            return;
        }
        _ => return,
    };
    // Only calls we are tracking (inbound ones) are reported.
    if !set_slot_state(&id, mapped) {
        return;
    }
    emit(VoiceEvent::Call(call_event(&id, mapped, reason)));
}

/// One attribute of the remote offer's audio stream, falling back to the
/// session level the way liblinphone's own SDP parser does (stream overrides
/// session). liblinphone exposes every parsed media attribute here.
unsafe fn remote_media_attribute(call: *mut ffi::LinphoneCall, name: &str) -> Option<String> {
    let remote = ffi::linphone_call_get_remote_params(call);
    if remote.is_null() {
        return None;
    }
    let name = CString::new(name).ok()?;
    cstr_opt(ffi::linphone_call_params_get_custom_sdp_media_attribute(
        remote,
        ffi::LinphoneStreamType::LinphoneStreamTypeAudio,
        name.as_ptr(),
    ))
    .or_else(|| {
        cstr_opt(ffi::linphone_call_params_get_custom_sdp_attribute(
            remote,
            name.as_ptr(),
        ))
    })
}

/// The harness's test call becomes a tracked slot once it has a Call-ID.
#[cfg(feature = "e2e")]
fn adopt_test_call(call: *mut ffi::LinphoneCall, id: &str) {
    CTX.with(|c| {
        let mut ctx = c.borrow_mut();
        let Some(ctx) = ctx.as_mut() else { return };
        if ctx.pending_test_call == Some(call) {
            ctx.pending_test_call = None;
            ctx.calls.insert(
                id.to_string(),
                CallSlot {
                    call,
                    app_call_id: None,
                    state: CallState::Connecting,
                    muted: false,
                    media_path: None,
                    encrypted: false,
                    streams_running_at: None,
                },
            );
        }
    });
}

fn with_slot<T>(id: &str, f: impl FnOnce(&mut CallSlot) -> T) -> Option<T> {
    CTX.with(|c| {
        c.borrow_mut()
            .as_mut()
            .and_then(|ctx| ctx.calls.get_mut(id))
            .map(f)
    })
}

/// Mandatory DTLS, checked on what was NEGOTIATED, not what was asked for:
/// the call becomes Active only when liblinphone reports its media keyed by
/// DTLS-SRTP, and a leg whose encryption is turned off is hung up, loudly.
unsafe extern "C" fn on_call_encryption_changed(
    _core: *mut ffi::LinphoneCore,
    call: *mut ffi::LinphoneCall,
    on: u8,
    _token: *const c_char,
) {
    let Some(id) = sip_call_id(call) else { return };
    let current = ffi::linphone_call_get_current_params(call);
    let dtls = on != 0
        && !current.is_null()
        && ffi::linphone_call_params_get_media_encryption(current)
            == ffi::LinphoneMediaEncryption::LinphoneMediaEncryptionDTLS;
    if !dtls {
        fail_unencrypted(call, &id, "media is not DTLS-SRTP encrypted — call ended");
        return;
    }
    let became_active = with_slot(&id, |s| {
        s.encrypted = true;
        let ready = s.streams_running_at.is_some() && s.state != CallState::Active;
        if ready {
            s.state = CallState::Active;
            s.media_path = media_path_of(call);
        }
        ready
    });
    if became_active == Some(true) {
        emit(VoiceEvent::Call(call_event(&id, CallState::Active, None)));
    }
}

unsafe fn fail_unencrypted(call: *mut ffi::LinphoneCall, id: &str, why: &str) {
    if set_slot_state(id, CallState::Error) {
        ffi::linphone_call_terminate(call);
        emit(VoiceEvent::Call(call_event(
            id,
            CallState::Error,
            Some(why.into()),
        )));
    }
}

/// Hang up any call whose streams have run unencrypted past the deadline.
unsafe fn enforce_dtls_deadline() {
    let overdue: Vec<(String, *mut ffi::LinphoneCall)> = CTX.with(|c| {
        c.borrow()
            .as_ref()
            .map(|ctx| {
                ctx.calls
                    .iter()
                    .filter(|(_, s)| {
                        !s.encrypted
                            && s.state != CallState::Error
                            && s.streams_running_at
                                .is_some_and(|t| t.elapsed() > DTLS_HANDSHAKE_DEADLINE)
                    })
                    .map(|(id, s)| (id.clone(), s.call))
                    .collect()
            })
            .unwrap_or_default()
    });
    for (id, call) in overdue {
        fail_unencrypted(
            call,
            &id,
            "the DTLS-SRTP handshake did not complete — call ended",
        );
    }
}

fn set_slot_state(id: &str, state: CallState) -> bool {
    CTX.with(|c| {
        c.borrow_mut()
            .as_mut()
            .and_then(|ctx| ctx.calls.get_mut(id))
            .map(|s| s.state = state)
            .is_some()
    })
}
