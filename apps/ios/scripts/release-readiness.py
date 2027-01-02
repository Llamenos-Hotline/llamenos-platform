#!/usr/bin/env python3
"""Would App Store Connect accept this build, and does it say what it does?

  release-readiness.py source        the tracked files; needs no build
  release-readiness.py app <.app>    a built app; needs `nm` (macOS)

`source`: the app's version is package.json's, and each English permission prompt in
Info.plist is the en.json string i18n codegen translates.

`app` reads what was actually built, the linked libraries included:
  * every "required reason" API a binary imports is declared in the privacy manifest of the
    bundle that holds the binary, and a manifest declares nothing its bundle does not use;
  * every permission-gated API a binary imports has a purpose string, and every purpose
    string has such an API behind it;
  * every locale ships the purpose strings, and every bundle carries the app's version.
"""

import json
import plistlib
import re
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]

APP_INFO_PLIST = "apps/ios/Sources/App/Info.plist"
PROMPT_KEYS = "packages/i18n/tools/ios-permission-prompts.json"

# Apple's "required reason" APIs, as the symbols a binary imports for them.
# https://developer.apple.com/documentation/bundleresources/describing-use-of-required-reason-api
REQUIRED_REASON_SYMBOLS = {
    "NSPrivacyAccessedAPICategoryFileTimestamp": {
        "_stat", "_fstat", "_lstat", "_fstatat", "_getattrlist", "_getattrlistbulk",
        "_fgetattrlist", "_getattrlistat", "_NSFileCreationDate", "_NSFileModificationDate",
        "_NSURLContentModificationDateKey", "_NSURLCreationDateKey",
    },
    "NSPrivacyAccessedAPICategorySystemBootTime": {"_mach_absolute_time"},
    "NSPrivacyAccessedAPICategoryDiskSpace": {
        "_statfs", "_statvfs", "_fstatfs", "_fstatvfs", "_NSFileSystemFreeSize",
        "_NSFileSystemSize", "_NSURLVolumeAvailableCapacityKey",
        "_NSURLVolumeAvailableCapacityForImportantUsageKey",
        "_NSURLVolumeAvailableCapacityForOpportunisticUsageKey", "_NSURLVolumeTotalCapacityKey",
    },
    "NSPrivacyAccessedAPICategoryActiveKeyboards": set(),
    "NSPrivacyAccessedAPICategoryUserDefaults": {"_OBJC_CLASS_$_NSUserDefaults"},
}
# The ones that are Objective-C selectors, not imported symbols.
REQUIRED_REASON_SELECTORS = {
    "NSPrivacyAccessedAPICategorySystemBootTime": b"systemUptime",
    "NSPrivacyAccessedAPICategoryActiveKeyboards": b"activeInputModes",
}

# Permission-gated APIs: the classes whose import makes App Store Connect ask for the key.
PURPOSE_STRING_SYMBOLS = {
    "NSCameraUsageDescription": {"AVCaptureDevice", "AVCaptureSession", "UIImagePickerController"},
    "NSMicrophoneUsageDescription": {"AVAudioSession", "AVAudioRecorder"},
    "NSSpeechRecognitionUsageDescription": {"SFSpeechRecognizer"},
    "NSFaceIDUsageDescription": {"LAContext"},
    "NSLocationWhenInUseUsageDescription": {"CLLocationManager"},
    "NSContactsUsageDescription": {"CNContactStore"},
    "NSPhotoLibraryUsageDescription": {"PHPhotoLibrary"},
    "NSCalendarsFullAccessUsageDescription": {"EKEventStore"},
    "NSBluetoothAlwaysUsageDescription": {"CBCentralManager", "CBPeripheralManager"},
    "NSMotionUsageDescription": {"CMMotionActivityManager", "CMPedometer"},
    "NSUserTrackingUsageDescription": {"ATTrackingManager"},
}

# Needed only by the DEVICE slice of a bundled library (linphone.framework links
# CLLocationManager there and not in its simulator slice), so a simulator build
# cannot show the need. A device build, the release archive, is judged both ways.
DEVICE_ONLY_KEYS = {"NSLocationWhenInUseUsageDescription"}

MACHO_MAGIC = {
    b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf", b"\xce\xfa\xed\xfe", b"\xcf\xfa\xed\xfe",
    b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf",
}
BUNDLE_SUFFIXES = (".app", ".appex", ".framework")
# What Xcode copies into an app built for testing and never into an archive.
TEST_SUPPORT = re.compile(r"\.xctest$|^(lib)?XC.*\.(framework|dylib)$|^Testing\.framework$|^_Testing_|^lib_Testing")


def load_plist(path):
    with open(path, "rb") as handle:
        return plistlib.load(handle)


def usage_keys(info):
    return {k for k in info if k.startswith("NS") and k.endswith("UsageDescription")}


def dotted(data, key):
    for part in key.split("."):
        data = data.get(part) if isinstance(data, dict) else None
    return data


# ── source ───────────────────────────────────────────────────────────────────

def check_source(repo=REPO):
    problems = []
    info = load_plist(repo / APP_INFO_PLIST)
    version = json.loads((repo / "package.json").read_text())["version"]
    if info.get("CFBundleShortVersionString") != version:
        problems.append(
            f"{APP_INFO_PLIST} is version {info.get('CFBundleShortVersionString')}, "
            f"package.json is {version}"
        )

    mapping = json.loads((repo / PROMPT_KEYS).read_text())
    english = json.loads((repo / "packages/i18n/locales/en.json").read_text())
    for key in sorted(usage_keys(info) | set(mapping)):
        if key not in mapping:
            problems.append(f"{key} is in Info.plist but not in {PROMPT_KEYS}, so it is never translated")
        elif key not in info:
            problems.append(f"{key} is in {PROMPT_KEYS} but not in Info.plist")
        elif info[key] != dotted(english, mapping[key]):
            problems.append(f"{key} in Info.plist differs from en.json {mapping[key]}")
    return problems


# ── built app ────────────────────────────────────────────────────────────────

def imported_symbols(binary):
    """The undefined symbols of a Mach-O file (every architecture in it)."""
    out = subprocess.run(
        ["nm", "-u", "-j", str(binary)], check=True, capture_output=True, text=True
    ).stdout
    return {line.strip().removesuffix("$INODE64") for line in out.splitlines() if line.strip()}


def is_macho(path):
    with open(path, "rb") as handle:
        return handle.read(4) in MACHO_MAGIC


def owning_bundle(path, app):
    for parent in path.parents:
        if parent == app or parent.suffix in BUNDLE_SUFFIXES:
            return parent
    raise ValueError(f"{path} is not inside {app}")


def bundle_usage(app, symbols_of):
    """bundle directory -> (required-reason categories, imported class names)."""
    used = {}
    for path in sorted(app.rglob("*")):
        if path.is_symlink() or not path.is_file() or not is_macho(path):
            continue
        if any(TEST_SUPPORT.search(part) for part in path.relative_to(app).parts):
            continue
        symbols = symbols_of(path)
        content = path.read_bytes()
        categories, classes = used.setdefault(owning_bundle(path, app), (set(), set()))
        for category, wanted in REQUIRED_REASON_SYMBOLS.items():
            if symbols & wanted:
                categories.add(category)
        for category, selector in REQUIRED_REASON_SELECTORS.items():
            if b"\0" + selector + b"\0" in content:
                categories.add(category)
        classes.update(s.removeprefix("_OBJC_CLASS_$_") for s in symbols if s.startswith("_OBJC_CLASS_$_"))
    return used


def declared_categories(bundle):
    manifest = bundle / "PrivacyInfo.xcprivacy"
    if not manifest.is_file():
        return set()
    return {
        entry["NSPrivacyAccessedAPIType"]
        for entry in load_plist(manifest).get("NSPrivacyAccessedAPITypes", [])
        if entry.get("NSPrivacyAccessedAPITypeReasons")
    }


def check_app(app, repo=REPO, symbols_of=imported_symbols):
    app = Path(app)
    problems = []
    used = bundle_usage(app, symbols_of)
    if app not in used:
        return [f"{app} holds no Mach-O binary: is it a built app?"]

    def name(bundle):
        return str(bundle.relative_to(app.parent))

    extensions = sorted(app.glob("PlugIns/*.appex"))
    for bundle in sorted(set(used) | {app}):
        categories = used.get(bundle, (set(), set()))[0]
        declared = declared_categories(bundle)
        for category in sorted(categories - declared):
            problems.append(f"{name(bundle)} uses {category}, which its privacy manifest does not declare")
        for category in sorted(declared - categories):
            problems.append(f"{name(bundle)} declares {category}, which none of its binaries use")

    # Purpose strings are the containing app's; frameworks run in its process.
    info = load_plist(app / "Info.plist")
    classes = set()
    for bundle, (_, imported) in used.items():
        if not any(bundle == e or e in bundle.parents for e in extensions):
            classes |= imported
    declared_keys = usage_keys(info)
    simulator = info.get("DTPlatformName") == "iphonesimulator"
    for key, apis in sorted(PURPOSE_STRING_SYMBOLS.items()):
        found = sorted(apis & classes)
        if found and key not in declared_keys:
            problems.append(f"the app links {', '.join(found)} but Info.plist has no {key}")
        if not found and key in declared_keys and not (simulator and key in DEVICE_ONLY_KEYS):
            problems.append(f"Info.plist declares {key} but nothing in the app links an API that needs it")
    for key in sorted(declared_keys - set(PURPOSE_STRING_SYMBOLS)):
        problems.append(f"{key} is declared but this script has no rule for which API needs it")

    locales = len(list((repo / "packages/i18n/locales").glob("*.json")))
    translated = sorted(app.glob("*.lproj/InfoPlist.strings"))
    if len(translated) != locales:
        problems.append(f"the app ships {len(translated)} InfoPlist.strings, expected {locales} (one per locale)")
    for strings in translated:
        missing = declared_keys - set(load_plist(strings))
        if missing:
            problems.append(f"{strings.parent.name} has no {', '.join(sorted(missing))}")

    version = json.loads((repo / "package.json").read_text())["version"]
    for bundle in [app, *extensions]:
        built = load_plist(bundle / "Info.plist").get("CFBundleShortVersionString")
        if built != version:
            problems.append(f"{name(bundle)} is version {built}, package.json is {version}")
    return problems


def main(argv):
    if argv == ["source"]:
        problems = check_source()
    elif len(argv) == 2 and argv[0] == "app":
        problems = check_app(argv[1])
    else:
        print(__doc__, file=sys.stderr)
        return 2
    for problem in problems:
        print(f"::error title=iOS release readiness::{problem}")
    if not problems:
        print(f"iOS release readiness ({argv[0]}): OK")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
