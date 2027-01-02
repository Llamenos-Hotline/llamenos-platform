# iOS Release Procedures

## Purpose

How an iOS build gets from a release tag to TestFlight and the App Store. CI builds, signs and publishes the IPA to a
GitHub Release. **CI never submits it to Apple**: you upload that same IPA from your own Mac.

What the current export method lets a person install, and why TestFlight is the route, is in
[ios-distribution.md](../deployment/ios-distribution.md). Read it once before your first release.

The accounts, signing identities and store records of the project's own instance are operator-side and are not in this
repository. The steps below are what you do with your own.

## Prerequisites

| What | Notes | If it is missing |
|---|---|---|
| Apple Developer Program membership and an App Store Connect app record | One record for the app's bundle id | Nothing can be uploaded |
| Your own identifiers, if you ship your own app | `DEVELOPMENT_TEAM` and both bundle ids in `apps/ios/project.yml`, `apps/ios/ExportOptions.plist`, `apps/ios/fastlane/Appfile`, and `APP_ID` / `NSE_ID` in `mobile-release.yml` | The archive signs for someone else's account and fails |
| An Apple Distribution certificate, and **two** App Store provisioning profiles | One for the app, one for its notification service extension (#747). Each profile's internal `Name` must match `ExportOptions.plist` | The archive step stops and prints both names |
| Repository secrets `IOS_CERTIFICATE_BASE64`, `IOS_CERTIFICATE_PASSWORD`, `IOS_PROVISIONING_PROFILE_BASE64`, `IOS_NOTIFICATION_SERVICE_PROVISIONING_PROFILE_BASE64`, `APPLE_TEAM_ID` | Read by the `build-ios` job | The job stops at "Require iOS signing credentials" and names each one (#743) |
| An App Store Connect API key | `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY` for the upload; `APPLE_API_KEY_BASE64`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER_ID` as secrets for `verify-release-live.yml` | The upload lane refuses to start; the live check fails |
| A Mac with Xcode, Ruby and `cd apps/ios && bundle install` | For the upload, and for any local check | |

Certificates and profiles expire. Check their dates in the developer portal before you cut a release, not after the
archive step fails.

## Before you cut the release

### 1. The trust sign-off

An iOS release ships a TLS trust decision (App Transport Security and the certificate pinner).

```bash
git fetch origin --tags
bun run trust:release-check --against v<last-release>
```

`OK` or `RECORDED` with exit 0: nothing more to do, but read what `RECORDED` recorded. `REFUSED`: stop and follow
[trust-signoff.md](trust-signoff.md). The sign-off must be merged **before** the tag is cut. A wrong pin disconnects
every installed app, and only a new app release undoes it.

### 2. CI on the commit being released

`ios-build-test` and every `ios-e2e` shard must have run and passed. `ios-compile-check` also checks, on the built app:

- `xcodegen generate` did not rewrite either `Info.plist` (#2794)
- the app's version is the one in `package.json`
- every "required reason" API that a binary uses is declared in that bundle's privacy manifest, and nothing else is (#4342)
- every permission-gated API has a purpose string, in every locale, and no purpose string is left over (#4342)

To run the source half yourself:

```bash
python3 apps/ios/scripts/release-readiness.py source
```

A new Linphone SDK version can change which frameworks need a manifest. Their manifests are in
`apps/ios/FrameworkPrivacy/`, one per framework, and the check names the framework and the category that is missing.

### 3. The device slice

Pull request CI builds for the simulator only. The bundled libraries' device slices link APIs their simulator slices do
not (`linphone.framework` refers to location services only there), so a privacy manifest or purpose string can pass CI
and still fail the release job, after the tag exists. Before you tag, build for a device on your Mac and check that
build. No certificate or provisioning profile is needed:

```bash
bun run codegen && bun run i18n:codegen
bun run ios:xcframework
cd apps/ios
xcodegen generate
xcodebuild build -project Llamenos.xcodeproj -scheme Llamenos -configuration Release \
  -sdk iphoneos -destination generic/platform=iOS -derivedDataPath build/device-check \
  CODE_SIGNING_ALLOWED=NO
python3 scripts/release-readiness.py app build/device-check/Build/Products/Release-iphoneos/Llamenos.app
```

It must end with `iOS release readiness (app): OK`. An unsigned build says nothing about signatures: the release job
verifies those on the signed archive.

### 4. The version

knope sets `CFBundleShortVersionString` in `apps/ios/Sources/App/Info.plist`. Never edit it by hand. The build number
(`CFBundleVersion`) is the workflow's run number, set during the build. App Store Connect refuses a build number it has
already seen for that version.

## Build

Cutting the release dispatches `mobile-release.yml` for iOS from the `v<version>` tag. To run it yourself, for a
release whose `v<version>-ios` does not exist yet:

```bash
gh workflow run mobile-release.yml --ref v<version> -f version=<version> -f platform=ios
```

The job, in order:

1. Refuses, before building anything, a version that is not `MAJOR.MINOR.PATCH` (Apple accepts no prerelease
   suffix), that is not the one in `package.json` and `Info.plist` at that ref, or whose `v<version>-ios` release is
   already published.
2. Builds the crypto XCFramework from `packages/crypto` (`./scripts/build-mobile.sh ios`) and copies it into `apps/ios/`.
   The Swift bindings and the XCFramework come from the same build; mixing builds crashes the app at launch.
3. Runs codegen (protocol types, strings, permission prompts) and `xcodegen generate`.
4. Archives and exports with `apps/ios/ExportOptions.plist`.
5. Reads the signed archive back: every signature (`codesign --verify --deep --strict`), the version and build number,
   the privacy manifests and permission prompts, and the extension and its keychain groups (#747).
6. Publishes `Llamenos.ipa`, its `.sha256` and `ios-build-meta.json` to `v<version>-ios`. The dSYMs are a workflow
   artifact kept for 30 days: download them if you want to symbolicate crashes later.

To build for the simulator on your own Mac (for diagnosis, never for upload): `bun run codegen && bun run i18n:codegen`,
then `bun run ios:xcframework` and `bun run ios:build`.

## Upload

### 1. Download and verify

```bash
gh release download v<version>-ios --repo <owner>/<repo> --dir ~/llamenos-ios
cd ~/llamenos-ios && shasum -a 256 -c Llamenos.ipa.sha256
unzip -o -q Llamenos.ipa -d unpacked
for key in CFBundleShortVersionString CFBundleVersion; do
  plutil -extract "$key" raw -o - unpacked/Payload/Llamenos.app/Info.plist
done
cat ios-build-meta.json
```

The two values printed must match `version` and `buildNumber` in `ios-build-meta.json`. If the exported IPA has
another file name, use that name.

### 2. TestFlight

Set `ASC_KEY_ID`, `ASC_ISSUER_ID` and `ASC_KEY` (the contents of the `.p8` key; see `apps/ios/fastlane/.env.example`).

```bash
cd apps/ios
bundle exec fastlane beta ipa:$HOME/llamenos-ios/Llamenos.ipa
```

The lane checks the checksum again and sends nothing if it does not match. Install the build from TestFlight on a real
device and check: setup and unlock, the permission prompts in your language, receiving a notification while locked, and
a call. The simulator proves none of these.

### 3. App Store review

Check [ios-app-store-metadata.md](../ios-app-store-metadata.md) first: `release` uploads the text in
`apps/ios/fastlane/metadata/` with the binary, and the privacy answers in App Store Connect must agree with the app's
privacy manifest.

```bash
bundle exec fastlane release ipa:$HOME/llamenos-ios/Llamenos.ipa
```

The lane submits for review and does **not** release automatically. After approval, release it in App Store Connect.

## What cannot be undone

- **A published `v<version>-ios` GitHub Release is immutable.** Its assets cannot be replaced. Cut a new version.
- **An uploaded build number is used up**, even if you never submit or release that build.
- **While a version is waiting for or in review** you can remove it from review in App Store Connect and submit another
  build.
- **A released version cannot be recalled from devices.** Apple offers no downgrade. You can pause a phased release or
  remove the app from sale, which stops new downloads only. The fix is a new version, through review again.
- **A TestFlight build** can be expired, which stops it launching for testers. It cannot be edited.

So a server rollback ([rollback.md](rollback.md)) does not roll the app back. Before you roll the server back, confirm
that the app version people already have still works against the older server.

## When a step fails

| Symptom | Cause | Fix |
|---|---|---|
| "is already published" | `v<version>-ios` exists | Release a new version |
| "iOS signing credential missing" | A repository secret is empty | Add the secret it names |
| "holds a profile named X, but ExportOptions.plist asks for Y" | Profile and export settings disagree | Change `ExportOptions.plist` or install the right profile |
| "Invalid iOS version" | A prerelease or malformed version | Release a `MAJOR.MINOR.PATCH` version |
| "Version X was requested, but this ref is Y" | The dispatched version is not the one at that ref | Dispatch from `v<version>` with the matching `version` |
| "a sealed resource is missing or invalid" (`codesign`) | Something changed a bundle after it was signed | Check the build phase that adds the framework privacy manifests (`apps/ios/project.yml`) |
| "uses NSPrivacyAccessedAPICategory…, which its privacy manifest does not declare" | New code or a new SDK version uses such an API | Add the category, with Apple's reason code, to that bundle's manifest |
| "links X but Info.plist has no NS…UsageDescription" | Same, for a permission | Add the string to `Info.plist`, `packages/i18n/locales/en.json` and `packages/i18n/tools/ios-permission-prompts.json` |
| The app crashes at launch with a UniFFI checksum error | XCFramework and bindings are from different builds | Rebuild both with `build-mobile.sh ios` |
| `SHA-256 mismatch` from fastlane | The download is not what CI published | Download again; if it persists, do not upload |
| App Store Connect rejects the build number | It was already used for this version | Cut a new version: a published IPA cannot be rebuilt |
