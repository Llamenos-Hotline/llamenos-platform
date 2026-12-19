# ISO Builder Internals

These files are invoked by `scripts/build-iso.sh` (the operator entrypoint)
inside a pinned Debian 13 Docker container. Operators should NOT run these
files directly.

| File | Purpose |
|------|---------|
| `Dockerfile` | Pinned Debian 13 builder image with xorriso, gpg, debian-keyring, etc. |
| `build-inside.sh` | Container entrypoint: GPG-verify upstream ISO, render preseed, stage helpers, repack |
| `preseed.cfg.template` | Debian preseed template with `${VAR}` placeholders |
| `render-preseed.sh` | Validates the network values and renders the preseed; in `--static-ip` mode it also emits the installer's static netcfg answers (#3818) |
| `late-command.sh` | Runs in installer chroot before reboot — stages SSH key, hardens sshd, calls dropbear-setup |
| `dropbear-setup.sh` | Runs in installer chroot — configures dropbear-initramfs for remote LUKS unlock |

See `docs/superpowers/specs/2026-04-09-fde-iso-builder-design.md` for the design rationale.
An operator install guide (`docs/deployment/iso-install.md`) has not yet been written.
