# apps/android

Native Kotlin/Compose Android client for Llamenos (minSdk 26, Material 3, Hilt DI + KSP, AGP 9.1, Gradle 9.4).

## Prerequisites

- **Android Studio** or the Android SDK CLI
- Rust + `cargo` (for building the JNI libraries)
- Java 17+

## Setup (first time)

```bash
bun run android:sdk:setup    # Install Android SDK components
# Build Rust JNI libraries (produces debug + release variants)
cd packages/crypto && ./scripts/build-mobile.sh android
# Copy to build-type source sets (these dirs are gitignored — create them first)
mkdir -p ../../apps/android/app/src/debug/jniLibs ../../apps/android/app/src/release/jniLibs
cp -r dist/android/jniLibs-debug/* ../../apps/android/app/src/debug/jniLibs/
cp -r dist/android/jniLibs-release/* ../../apps/android/app/src/release/jniLibs/
```

## Commands

```bash
bun run test:android          # Unit tests + lint + build androidTest APK
bun run test:android:e2e      # Cucumber BDD E2E on connected device/emulator

# Direct Gradle (from apps/android/)
./gradlew testDebugUnitTest         # Unit tests
./gradlew lintDebug                 # Lint
./gradlew compileDebugAndroidTestKotlin  # Compile E2E test APK
./gradlew assembleDebug             # Build debug APK
```

## Changing a dependency

Every file the build downloads is checked against the sha256 recorded in
`gradle/verification-metadata.xml`. A new version has none, so after a change to the version
catalog, a plugin or the Gradle wrapper the build can fail with `Dependency verification failed`
until that file is regenerated.

Regeneration records whatever it downloads, so it is never automatic: you run it and you read
the diff.

1. Read the release notes of what you are bumping. The command runs the new build plugins on
   your machine.
2. On Linux, with Java 17, Bun (`mise install`) and the Android SDK (`ANDROID_HOME` set), from
   the repository root:

   ```bash
   scripts/ci/android-verification-metadata.sh
   ```

   It installs JavaScript dependencies, generates sources, then builds debug and release from an
   empty Gradle home. It downloads everything, so give it time: one run took 34 minutes.
3. Read its summary and `git diff`:
   - Added and removed entries should be the versions you changed and what they pull in. Explain
     any other before you commit it.
   - `CHANGED` means a file already recorded for a published version now has a different
     checksum. The script fails and leaves the committed file as it was. Do not work around it:
     compare both values with what the publisher releases. Only if the publisher confirms the new
     file, delete that `<artifact>` element from the XML and run the script again.
4. Commit the XML with the version change.

### Dependabot's bumps

Dependabot cannot run the script, so a bump of its own that needs new checksums fails
`android-build-test` and `android-release-logcat`, with an annotation saying so. Do not push to
the `dependabot/*` branch: the `authorship` check in `ci-status` accepts only Dependabot's
commits there. Bring the bump onto a branch of your own instead:

```bash
git fetch origin
git switch -c android-deps origin/main
git cherry-pick --no-commit origin/main..origin/dependabot/gradle/<rest of its branch name>
scripts/ci/android-verification-metadata.sh
git add apps/android/gradle/verification-metadata.xml
git commit -m "build: bump the android-gradle group"
```

`--no-commit` makes the commit yours. Open a pull request with a `build:` title and close
Dependabot's.

## Structure

```
app/src/main/
  java/org/llamenos/
    crypto/       # CryptoService singleton (JNI wrapper, keys never leave this layer)
    api/          # API client
    ui/           # Compose screens and navigation
    di/           # Hilt dependency injection modules
    service/      # Background services (push, call handling)
  res/            # Resources (layouts, strings, drawables)
app/src/debug/
  jniLibs/          # Debug .so files (test-kdf, x86_64 emulator — gitignored)
app/src/release/
  jniLibs/          # Release .so files (production Argon2, arm64/armv7 — gitignored)
gradle/
  libs.versions.toml  # Version catalog
```

## Crypto (UniFFI JNI)

`CryptoService` is a Hilt singleton wrapping the Rust FFI. Device private keys are stored in `EncryptedSharedPreferences` (Android Keystore-backed) and never cross the service boundary into ViewModels or UI.

Build the Rust native libraries:
```bash
cd packages/crypto && ./scripts/build-mobile.sh android
```
This produces two variants:
- `dist/android/jniLibs-debug/` — test-kdf params (1MB/1iter/1lane), x86_64 emulator only
- `dist/android/jniLibs-release/` — production Argon2id params (64MB/3iter/4lanes), arm64-v8a + armeabi-v7a

Copy to the corresponding Gradle build-type source sets (gitignored, so absent in a fresh checkout — `cp` will not create them):
```bash
mkdir -p ../../apps/android/app/src/debug/jniLibs ../../apps/android/app/src/release/jniLibs
cp -r dist/android/jniLibs-debug/* ../../apps/android/app/src/debug/jniLibs/
cp -r dist/android/jniLibs-release/* ../../apps/android/app/src/release/jniLibs/
```

There is no mock crypto fallback. Without these `.so` files, `NativeCryptoLibrary` logs an
ERROR (tag `NativeCryptoLibrary`) naming the missing `llamenos_core` library, and every crypto
operation hard-fails with a `NativeCryptoLibraryMissingException` that carries the original
`UnsatisfiedLinkError` and these build instructions. The PIN screen shows that message instead
of "Incorrect PIN" and does not count it as a failed attempt. JVM unit tests run without the
native library by design.

## Version Management

Versions are managed by **knope** — never manually edit version strings in `build.gradle.kts` or `gradle.properties`. Use `bun run version:bump`.
