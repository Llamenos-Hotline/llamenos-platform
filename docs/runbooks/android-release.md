# Android Release Procedures

## Purpose

How Android builds reach the Play Console internal testing track and are promoted to production. Every upload runs on your own machine.

## Before you build: the trust sign-off (mandatory)

An Android release ships a TLS trust decision (certificate pins, cleartext and loopback policy). If that decision
moved since the last release, the release check says so. **Until M3** it only records what changed (`RECORDED`, exit 0, written into the
release record); **from M3** (`"enforcement": "enforce"` in `docs/security/trust-signoffs.json`) **no client artifact is produced** until the approver has
recorded a sign-off naming the new snapshot's digest, merged to `main` **before** the release tag is cut.
(Android's pins live in `CertificatePins.kt` and `network_security_config.xml`.)

```bash
git fetch origin --tags
bun run trust:release-check --against v<last-release>
```

Exit 0 and `OK` or `RECORDED` — nothing more to do (read what `RECORDED` recorded). `REFUSED` — stop and follow
[trust-signoff.md](trust-signoff.md): read the printed diff, decide whether each changed value is one
you meant to change, then `bun run trust:signoff`. A wrong value disconnects every installed client
and only an app-store release undoes it. There is no bypass; `sign-artifacts.sh` and
`promote-release.sh` repeat the check and exit 3. The check runs from the *last release's* tree, never the candidate's own.

## What CI does

When a release is cut, `mobile-release.yml` builds and signs the app and records its `versionCode`. It never
uploads to Play. The signed AAB is the run's `android-release` workflow artifact (kept 30 days); the signed APK,
its checksum and `android-build-meta.json` are published on the `v<version>-android` GitHub Release.

| Repository secret | Description |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | Base64-encoded upload keystore |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore password |
| `ANDROID_KEY_ALIAS` | Signing key alias |
| `ANDROID_KEY_PASSWORD` | Key password |

## Sign in to publish (no key file)

There is no service-account key anywhere. You sign in as yourself and act as the publishing service account,
using [Application Default Credentials](https://cloud.google.com/docs/authentication/use-service-account-impersonation)
with impersonation. Fastlane's `supply` picks these up when no `json_key` is given.

Once per instance, create the service accounts and give them access:
[play-console-checklist.md, section 14](../play-console-checklist.md#section-14-service-accounts-for-play-no-key-files).

Once per machine (needs the [gcloud CLI](https://cloud.google.com/sdk/docs/install)):

```bash
gcloud auth application-default login \
  --impersonate-service-account=<publisher>@<project-id>.iam.gserviceaccount.com
cd apps/android && bundle install
bundle exec fastlane android dry_run
```

`dry_run` opens an edit, has Play validate it and deletes it, so nothing is published. Leave `SUPPLY_JSON_KEY`,
`SUPPLY_JSON_KEY_DATA` and `GOOGLE_APPLICATION_CREDENTIALS` unset, because each one overrides the sign-in.

The login file under `~/.config/gcloud/` holds your own refresh token. When you have finished publishing, remove it:
`gcloud auth application-default revoke`.

## Upload to the internal track

Upload the AAB CI built, not a local rebuild: it carries the `versionCode` that `verify-release-live.yml` expects.
From the repository root, with `<run-id>` the run that built the version:

```bash
gh run download <run-id> -n android-release -D apps/android/app/build/outputs
gh attestation verify apps/android/app/build/outputs/bundle/release/app-release.aab --repo <owner>/<repo>
cd apps/android && bundle exec fastlane android internal
```

To upload the store listing, screenshots and changelog without a binary, name the release the changelog belongs to:

```bash
SUPPLY_VERSION_CODE=<versionCode> bundle exec fastlane android metadata
```

An app with its own `applicationId` also sets `SUPPLY_PACKAGE_NAME`.

## Promote to production

#### 1. Verify the internal track is stable

Check Play Console > Internal testing > Review the build. Confirm:
- No crash spikes in the internal track
- All internal testers have verified the build

#### 2. Promote

```bash
cd apps/android
bundle exec fastlane android promote_to_production
```

If the internal track holds more than one release, pick one with `SUPPLY_VERSION_CODE=<versionCode>`.

#### 3. Verify in Play Console

- Check Play Console > Production > Release dashboard
- Confirm the correct version is rolling out
- Monitor crash-free rate for 24h

## Version Management

- `versionName` is managed by knope (e.g., `1.2.3`)
- `versionCode` in CI is overridden by `github.run_number` for monotonic Play Store compliance
- Never manually edit version values — use `bun run version:bump <major|minor|patch>`

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Upload rejected by Play Store | versionCode not monotonic | Check `github.run_number` — ensure it's higher than last upload |
| Signing error | Wrong keystore | Verify `ANDROID_KEYSTORE_BASE64` matches the upload key registered with Play Console |
| `Your credentials were not found` | No sign-in on this machine | Run the `gcloud auth application-default login` command above |
| `Permission 'iam.serviceAccounts.getAccessToken' denied` | Your Google account may not act as the service account | Grant it `roles/iam.serviceAccountTokenCreator` ([section 14](../play-console-checklist.md#section-14-service-accounts-for-play-no-key-files)) |
| `The caller does not have permission` | The service account lacks access to the app in Play Console | Grant it in Play Console > Users and permissions |
