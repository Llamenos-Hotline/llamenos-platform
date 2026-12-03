# Desktop Update Release Operations

## Purpose

How desktop updates are published to the update server, and how to manually re-upload if needed.

## Status (read first)

The **GitHub Release** `v<version>-desktop` (titled `<version> Desktop`) is the working,
always-on channel and needs nothing from the server. Releases cut before the
version-first tag scheme are tagged `desktop-v<version>` instead; tags are immutable, so
both forms exist (try `v<version>-desktop` first, fall back to `desktop-v<version>`). The self-hosted updater origin
(`updates.<domain>` / `releases.<domain>`) is an *additional* channel and is **not
yet functional end to end**: `scripts/generate-update-manifest.sh` produces
`"platforms": {}` for the real release artifacts (it searches for
`*.app.tar.gz.sig` / `*.nsis.zip.sig` / `*.AppImage.tar.gz.sig`; Tauri v2 ships
`*.AppImage.sig`, `*-setup.exe.sig`, `*.msi.sig`), and `RUSTFS_PUBLIC_URL` is never
set by the workflow, so URLs default to `https://releases.llamenos-hotline.org`. Details and
the hosting options: [`docs/deployment/first-deploy.md` §6](../deployment/first-deploy.md#6-serving-desktop-updates-from-this-box).

## Before you build: the trust sign-off (mandatory)

A desktop release ships a TLS trust decision (certificate pins, cleartext and loopback policy). If that decision
moved since the last release, the release check says so. **Until M3** it only records what changed (`RECORDED`, exit 0, written into the
release record); **from M3** (`"enforcement": "enforce"` in `docs/security/trust-signoffs.json`) **no client artifact is produced** until the approver has
recorded a sign-off naming the new snapshot's digest, merged to `main` **before** the release tag is cut.
(The desktop pin set is `production_pins()` in `apps/desktop/src/cert_pin.rs`.)

```bash
git fetch origin --tags
bun run trust:release-check --against v<last-release>
```

Exit 0 and `OK` or `RECORDED` — nothing more to do (read what `RECORDED` recorded). `REFUSED` — stop and follow
[trust-signoff.md](trust-signoff.md): read the printed diff, decide whether each changed value is one
you meant to change, then `bun run trust:signoff`. A wrong value disconnects every installed client
and only an app-store release undoes it. There is no bypass; `sign-artifacts.sh` and
`promote-release.sh` repeat the check and exit 3. The check runs from the *last release's* tree, never the candidate's own.

## What the server serves

`updates.<domain>` and `releases.<domain>` are vhosts of the box's single Caddy
(role `llamenos-caddy`, enabled by `llamenos_update_server_enabled`), serving
`/opt/llamenos/services/update-server/artifacts` read-only:

```
desktop/latest.json                 <- tauri.conf.json plugins.updater.endpoints
desktop/v<version>/<installer>      <- URLs inside latest.json
desktop/v<version>/<installer>.sig
```

Only `/desktop/*` and `/health` are served; everything else is 404.

## CI flow (`tauri-release.yml`)

1. Builds and signs (minisign, `TAURI_SIGNING_PRIVATE_KEY`) the desktop artifacts.
2. **Always** publishes the GitHub Release `v<version>-desktop` (titled `<version> Desktop`) with every installer, its `.sig`, `CHECKSUMS.txt`, SBOM and `build-info.json`.
3. **Only if all five** of `RELEASES_REPO_PAT`, `RUSTFS_ACCESS_KEY`, `RUSTFS_SECRET_KEY`, `RUSTFS_ENDPOINT`, `RUSTFS_STAGING_BUCKET` are set: uploads to `s3://<bucket>/desktop/v<version>/…` and `s3://<bucket>/desktop/latest.json`, and commits checksums/SBOM to the `llamenos-releases` repo. None set → skipped cleanly; some set → the job fails.
4. The Tauri updater verifies the minisign signature against the pubkey embedded in `tauri.conf.json` before applying.

## Manual publish to the box

Once the manifest generator is fixed (or a correct `latest.json` is produced by
hand — one `platforms` entry per target with `signature` = the contents of the
installer's `.sig` and `url` = `https://releases.<domain>/desktop/v<version>/<installer>`):

```bash
# 1. get the signed artifacts (GitHub Release is the source of truth).
#    Tag is v<version>-desktop; a release cut before the version-first scheme is desktop-v<version>.
gh release download v<version>-desktop --repo Llamenos-Hotline/llamenos-platform -D flat-artifacts \
  || gh release download desktop-v<version> --repo Llamenos-Hotline/llamenos-platform -D flat-artifacts

# 2. manifest (URLs must point at the self-hosted origin)
VERSION=<version> RUSTFS_PUBLIC_URL=https://releases.<domain> \
  ./scripts/generate-update-manifest.sh flat-artifacts        # writes ./latest.json — check it has platform entries!

# 3. upload: versioned files first, the manifest LAST (it is what clients read)
rsync -av flat-artifacts/ -e "ssh -p <ssh_port> -i ~/.ssh/<key>" \
  deploy@<ipv4>:/opt/llamenos/services/update-server/artifacts/desktop/v<version>/
rsync -av latest.json -e "ssh -p <ssh_port> -i ~/.ssh/<key>" \
  deploy@<ipv4>:/opt/llamenos/services/update-server/artifacts/desktop/latest.json

# 4. verify
curl -fsS https://updates.<domain>/desktop/latest.json | jq '.version, (.platforms | keys)'
```

## Anti-Rollback

The Tauri updater in `src/client/lib/updater.ts` enforces a version floor — clients reject updates with a version lower than their current version. This prevents downgrade attacks even if `latest.json` is tampered with (signature verification would also catch this).
