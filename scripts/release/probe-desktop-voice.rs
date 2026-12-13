use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::ptr;

#[cfg(unix)]
mod dynamic {
    use super::*;
    use std::os::unix::ffi::OsStrExt;

    #[link(name = "dl")]
    unsafe extern "C" {
        fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        fn dlclose(handle: *mut c_void) -> c_int;
        fn dlerror() -> *const c_char;
    }

    pub struct Library(*mut c_void);

    impl Library {
        pub fn open(path: &Path) -> Result<Self, String> {
            let path = CString::new(path.as_os_str().as_bytes())
                .map_err(|_| "library path contains NUL".to_string())?;
            let handle = unsafe { dlopen(path.as_ptr(), 2) };
            if handle.is_null() {
                Err(error())
            } else {
                Ok(Self(handle))
            }
        }

        pub unsafe fn symbol<T: Copy>(&self, name: &'static [u8]) -> Result<T, String> {
            let address = unsafe { dlsym(self.0, name.as_ptr().cast()) };
            if address.is_null() {
                return Err(format!("missing symbol {}: {}", symbol_name(name), error()));
            }
            assert_eq!(std::mem::size_of::<T>(), std::mem::size_of::<*mut c_void>());
            Ok(unsafe { std::mem::transmute_copy(&address) })
        }
    }

    impl Drop for Library {
        fn drop(&mut self) {
            unsafe { dlclose(self.0) };
        }
    }

    fn error() -> String {
        let message = unsafe { dlerror() };
        if message.is_null() {
            "dynamic loader failed".to_string()
        } else {
            unsafe { CStr::from_ptr(message) }
                .to_string_lossy()
                .into_owned()
        }
    }

    fn symbol_name(name: &[u8]) -> String {
        String::from_utf8_lossy(&name[..name.len().saturating_sub(1)]).into_owned()
    }
}

#[cfg(windows)]
mod dynamic {
    use super::*;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LoadLibraryW(path: *const u16) -> *mut c_void;
        fn GetProcAddress(module: *mut c_void, name: *const u8) -> *mut c_void;
        fn FreeLibrary(module: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }

    pub struct Library(*mut c_void);

    impl Library {
        pub fn open(path: &Path) -> Result<Self, String> {
            let wide = path
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect::<Vec<_>>();
            let handle = unsafe { LoadLibraryW(wide.as_ptr()) };
            if handle.is_null() {
                Err(format!("LoadLibraryW failed: {}", unsafe {
                    GetLastError()
                }))
            } else {
                Ok(Self(handle))
            }
        }

        pub unsafe fn symbol<T: Copy>(&self, name: &'static [u8]) -> Result<T, String> {
            let address = unsafe { GetProcAddress(self.0, name.as_ptr()) };
            if address.is_null() {
                return Err(format!(
                    "missing symbol {}: {}",
                    String::from_utf8_lossy(&name[..name.len().saturating_sub(1)]),
                    unsafe { GetLastError() }
                ));
            }
            assert_eq!(std::mem::size_of::<T>(), std::mem::size_of::<*mut c_void>());
            Ok(unsafe { std::mem::transmute_copy(&address) })
        }
    }

    impl Drop for Library {
        fn drop(&mut self) {
            unsafe { FreeLibrary(self.0) };
        }
    }
}

use dynamic::Library;

type FactoryGet = unsafe extern "C" fn() -> *mut c_void;
type FactorySetDir = unsafe extern "C" fn(*mut c_void, *const c_char);
type FactoryCreateCore =
    unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char, *mut c_void) -> *mut c_void;
type CoreEnable = unsafe extern "C" fn(*mut c_void, c_int);
type CoreFilterSupported = unsafe extern "C" fn(*mut c_void, *const c_char) -> u8;
type CoreGetMsFactory = unsafe extern "C" fn(*mut c_void) -> *mut c_void;
type CoreUnref = unsafe extern "C" fn(*mut c_void);
type GetSoundCardManager = unsafe extern "C" fn(*mut c_void) -> *mut c_void;
type ListNext = unsafe extern "C" fn(*const c_void) -> *mut c_void;
type ListGetData = unsafe extern "C" fn(*const c_void) -> *mut c_void;

struct Core {
    pointer: *mut c_void,
    unref: CoreUnref,
}

impl Drop for Core {
    fn drop(&mut self) {
        unsafe { (self.unref)(self.pointer) };
    }
}

fn path_cstring(path: &Path) -> Result<CString, String> {
    #[cfg(unix)]
    let bytes = {
        use std::os::unix::ffi::OsStrExt;
        path.as_os_str().as_bytes().to_vec()
    };
    #[cfg(windows)]
    let bytes = path.to_string_lossy().as_bytes().to_vec();
    CString::new(bytes).map_err(|_| format!("path contains NUL: {}", path.display()))
}

unsafe fn read_pointer(address: *mut c_void, offset: usize) -> *mut c_void {
    unsafe {
        address
            .cast::<u8>()
            .add(offset)
            .cast::<*mut c_void>()
            .read_unaligned()
    }
}

unsafe fn wasapi_descriptors(
    core: *mut c_void,
    get_ms_factory: CoreGetMsFactory,
    search_dir: &Path,
) -> Result<usize, String> {
    let ms = Library::open(&search_dir.join("mediastreamer2.dll"))?;
    let lists = Library::open(&search_dir.join("bctoolbox.dll"))?;
    let get_manager: GetSoundCardManager =
        unsafe { ms.symbol(b"ms_factory_get_snd_card_manager\0")? };
    let list_next: ListNext = unsafe { lists.symbol(b"bctbx_list_next\0")? };
    let list_data: ListGetData = unsafe { lists.symbol(b"bctbx_list_get_data\0")? };
    let factory = unsafe { get_ms_factory(core) };
    if factory.is_null() {
        return Err("linphone_core_get_ms_factory returned NULL".to_string());
    }
    let manager = unsafe { get_manager(factory) };
    if manager.is_null() {
        return Err("ms_factory_get_snd_card_manager returned NULL".to_string());
    }

    let mut node = unsafe { read_pointer(manager, 16) };
    let mut descriptors = 0;
    for _ in 0..256 {
        if node.is_null() {
            break;
        }
        let descriptor = unsafe { list_data(node) };
        if descriptor.is_null() {
            return Err("sound-card descriptor list contains NULL".to_string());
        }
        let driver = unsafe { read_pointer(descriptor, 0) };
        if driver.is_null() {
            return Err("sound-card descriptor has NULL driver_type".to_string());
        }
        if unsafe { CStr::from_ptr(driver.cast()) }.to_bytes() == b"WASAPI"
            && !unsafe { read_pointer(descriptor, 64) }.is_null()
            && !unsafe { read_pointer(descriptor, 72) }.is_null()
        {
            descriptors += 1;
        }
        node = unsafe { list_next(node) };
    }
    Ok(descriptors)
}

fn run() -> Result<(), String> {
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    if args.len() != 6 {
        return Err(
            "usage: probe <liblinphone> <resources> <plugins> <state> <search-dir> <wasapi:0|1>"
                .to_string(),
        );
    }
    let lib_path = PathBuf::from(&args[0]);
    let resources = path_cstring(Path::new(&args[1]))?;
    let plugins = path_cstring(Path::new(&args[2]))?;
    let state = path_cstring(Path::new(&args[3]))?;
    let search_dir = PathBuf::from(&args[4]);
    let probe_wasapi = args[5] == "1";

    let lib =
        Library::open(&lib_path).map_err(|error| format!("{}: {error}", lib_path.display()))?;
    let factory_get: FactoryGet = unsafe { lib.symbol(b"linphone_factory_get\0")? };
    let set_data_dir: FactorySetDir = unsafe { lib.symbol(b"linphone_factory_set_data_dir\0")? };
    let set_config_dir: FactorySetDir =
        unsafe { lib.symbol(b"linphone_factory_set_config_dir\0")? };
    let set_resources_dir: FactorySetDir =
        unsafe { lib.symbol(b"linphone_factory_set_top_resources_dir\0")? };
    let set_plugins_dir: FactorySetDir =
        unsafe { lib.symbol(b"linphone_factory_set_msplugins_dir\0")? };
    let create_core: FactoryCreateCore =
        unsafe { lib.symbol(b"linphone_factory_create_core_3\0")? };
    let enable_database: CoreEnable = unsafe { lib.symbol(b"linphone_core_enable_database\0")? };
    let enable_lime: CoreEnable = unsafe { lib.symbol(b"linphone_core_enable_lime_x3dh\0")? };
    let filter_supported: CoreFilterSupported =
        unsafe { lib.symbol(b"linphone_core_is_media_filter_supported\0")? };
    let get_ms_factory: CoreGetMsFactory =
        unsafe { lib.symbol(b"linphone_core_get_ms_factory\0")? };
    let core_unref: CoreUnref = unsafe { lib.symbol(b"linphone_core_unref\0")? };

    let factory = unsafe { factory_get() };
    if factory.is_null() {
        return Err("linphone_factory_get returned NULL".to_string());
    }
    unsafe {
        set_data_dir(factory, state.as_ptr());
        set_config_dir(factory, state.as_ptr());
        set_resources_dir(factory, resources.as_ptr());
        set_plugins_dir(factory, plugins.as_ptr());
    }
    let core = unsafe { create_core(factory, ptr::null(), ptr::null(), ptr::null_mut()) };
    if core.is_null() {
        return Err("linphone_factory_create_core_3 returned NULL".to_string());
    }
    let core = Core {
        pointer: core,
        unref: core_unref,
    };
    unsafe {
        enable_database(core.pointer, 0);
        enable_lime(core.pointer, 0);
    }
    let filter = CString::new("MSWebRTCAEC").expect("static filter name");
    println!(
        "SUPPORTED={}",
        if unsafe { filter_supported(core.pointer, filter.as_ptr()) } != 0 {
            1
        } else {
            0
        }
    );
    let descriptors = if probe_wasapi {
        unsafe { wasapi_descriptors(core.pointer, get_ms_factory, &search_dir)? }
    } else {
        0
    };
    println!("WASAPI_DESCRIPTORS={descriptors}");
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("PROBE_ERROR={error}");
        std::process::exit(1);
    }
}
