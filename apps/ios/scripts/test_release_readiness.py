#!/usr/bin/env python3
"""release-readiness.py: the tracked files pass, and each defect it names fails.

The built-app check is given its symbols here; on a real build they come from `nm`
(ci.yml's ios-compile-check runs it on the app it has just compiled).
"""

import importlib.util
import json
import plistlib
import tempfile
import unittest
from pathlib import Path

_spec = importlib.util.spec_from_file_location(
    "release_readiness", Path(__file__).with_name("release-readiness.py")
)
readiness = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(readiness)

MACHO = b"\xcf\xfa\xed\xfe"
USER_DEFAULTS = "NSPrivacyAccessedAPICategoryUserDefaults"
TIMESTAMP = "NSPrivacyAccessedAPICategoryFileTimestamp"
MIC = "NSMicrophoneUsageDescription"


def write_plist(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(plistlib.dumps(data))


def manifest(*categories):
    return {
        "NSPrivacyAccessedAPITypes": [
            {"NSPrivacyAccessedAPIType": c, "NSPrivacyAccessedAPITypeReasons": ["X"]} for c in categories
        ]
    }


class SourceTests(unittest.TestCase):
    def test_the_repository_passes(self):
        self.assertEqual(readiness.check_source(), [])

    def repo(self, *, version="1.2.3", prompt="Mic."):
        root = Path(tempfile.mkdtemp(dir=self.tmp.name))
        write_plist(
            root / readiness.APP_INFO_PLIST,
            {"CFBundleShortVersionString": version, MIC: prompt},
        )
        (root / "package.json").write_text(json.dumps({"version": "1.2.3"}))
        mapping = root / readiness.PROMPT_KEYS
        mapping.parent.mkdir(parents=True)
        mapping.write_text(json.dumps({MIC: "iosPermission.microphone"}))
        locales = root / "packages/i18n/locales"
        locales.mkdir()
        (locales / "en.json").write_text(json.dumps({"iosPermission": {"microphone": "Mic."}}))
        return root

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def test_version_drift_fails(self):
        (problem,) = readiness.check_source(self.repo(version="1.0"))
        self.assertIn("is version 1.0, package.json is 1.2.3", problem)

    def test_a_prompt_that_differs_from_en_json_fails(self):
        (problem,) = readiness.check_source(self.repo(prompt="Something else."))
        self.assertIn("differs from en.json", problem)


class AppTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.repo = root / "repo"
        (self.repo / "packages/i18n/locales").mkdir(parents=True)
        (self.repo / "packages/i18n/locales/en.json").write_text("{}")
        (self.repo / "package.json").write_text(json.dumps({"version": "1.2.3"}))
        self.app = root / "Llamenos.app"
        self.framework = self.app / "Frameworks/lib.framework"
        self.symbols = {"Llamenos": {"_OBJC_CLASS_$_AVAudioSession"}, "lib": {"_stat"}}
        for binary in (self.app / "Llamenos", self.framework / "lib"):
            binary.parent.mkdir(parents=True, exist_ok=True)
            binary.write_bytes(MACHO)
        write_plist(self.app / "Info.plist", {"CFBundleShortVersionString": "1.2.3", MIC: "Mic."})
        write_plist(self.app / "en.lproj/InfoPlist.strings", {MIC: "Mic."})
        write_plist(self.framework / "PrivacyInfo.xcprivacy", manifest(TIMESTAMP))

    def check(self):
        return readiness.check_app(self.app, self.repo, lambda path: self.symbols[path.name])

    def assert_one(self, fragment):
        problems = self.check()
        self.assertEqual(len(problems), 1, problems)
        self.assertIn(fragment, problems[0])

    def test_a_matching_app_passes(self):
        self.assertEqual(self.check(), [])

    def test_what_xcode_adds_only_for_testing_is_ignored(self):
        for relative in ("Frameworks/XCTest.framework/XCTest", "Frameworks/libXCTestBundleInject.dylib",
                         "PlugIns/LlamenosTests.xctest/LlamenosTests"):
            binary = self.app / relative
            binary.parent.mkdir(parents=True, exist_ok=True)
            binary.write_bytes(MACHO)
            self.symbols[binary.name] = {"_statfs", "_OBJC_CLASS_$_AVCaptureDevice"}
        self.assertEqual(self.check(), [])

    def test_a_framework_without_a_manifest_fails_even_if_the_app_declares_it(self):
        (self.framework / "PrivacyInfo.xcprivacy").unlink()
        write_plist(self.app / "PrivacyInfo.xcprivacy", manifest(TIMESTAMP))
        problems = self.check()
        self.assertTrue(any("lib.framework uses " + TIMESTAMP in p for p in problems), problems)
        self.assertTrue(any("declares " + TIMESTAMP in p for p in problems), problems)

    def test_an_undeclared_api_in_the_app_fails(self):
        self.symbols["Llamenos"].add("_OBJC_CLASS_$_NSUserDefaults")
        self.assert_one("Llamenos.app uses " + USER_DEFAULTS)

    def test_a_selector_counts_as_use(self):
        (self.app / "Llamenos").write_bytes(MACHO + b"\0systemUptime\0")
        self.assert_one("NSPrivacyAccessedAPICategorySystemBootTime")

    def test_a_linked_api_without_a_purpose_string_fails(self):
        self.symbols["lib"].add("_OBJC_CLASS_$_CLLocationManager")
        self.assert_one("links CLLocationManager but Info.plist has no NSLocationWhenInUseUsageDescription")

    def test_a_purpose_string_nothing_needs_fails(self):
        self.symbols["Llamenos"] = set()
        self.assert_one("declares " + MIC)

    def test_only_a_simulator_build_excuses_the_device_only_location_string(self):
        location = "NSLocationWhenInUseUsageDescription"
        info = {"CFBundleShortVersionString": "1.2.3", MIC: "Mic.", location: "Loc."}
        write_plist(self.app / "en.lproj/InfoPlist.strings", {MIC: "Mic.", location: "Loc."})
        write_plist(self.app / "Info.plist", {**info, "DTPlatformName": "iphonesimulator"})
        self.assertEqual(self.check(), [])
        write_plist(self.app / "Info.plist", {**info, "DTPlatformName": "iphoneos"})
        self.assert_one("declares " + location)

    def test_a_missing_translation_fails(self):
        write_plist(self.app / "en.lproj/InfoPlist.strings", {})
        self.assert_one("en.lproj has no " + MIC)

    def test_a_missing_locale_fails(self):
        (self.repo / "packages/i18n/locales/fr.json").write_text("{}")
        self.assert_one("ships 1 InfoPlist.strings, expected 2")

    def test_an_extension_with_another_version_fails(self):
        write_plist(self.app / "PlugIns/N.appex/Info.plist", {"CFBundleShortVersionString": "1.0"})
        self.assert_one("N.appex is version 1.0")


if __name__ == "__main__":
    unittest.main()
