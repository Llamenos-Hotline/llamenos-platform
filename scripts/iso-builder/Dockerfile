# scripts/iso-builder/Dockerfile
# Pinned Debian 13 builder image used by scripts/build-iso.sh.
# All tool versions are pinned to support reproducible ISO output.

# Pinned base image. Update via:
#   docker pull debian:13.4-slim
#   docker inspect debian:13.4-slim --format '{{index .RepoDigests 0}}'
FROM debian:13.4-slim@sha256:4ffb3a1511099754cddc70eb1b12e50ffdb67619aa0ab6c13fcd800a78ef7c7a

# Reproducible-build env
ENV SOURCE_DATE_EPOCH=1735689600
ENV DEBIAN_FRONTEND=noninteractive
ENV LC_ALL=C
ENV TZ=UTC

# Install build tools.
# debian-keyring provides /usr/share/keyrings/debian-role-keys.gpg used by
# build-inside.sh to verify the upstream netinst ISO signature.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      debian-keyring \
      gnupg \
      wget \
      xorriso \
      isolinux \
      syslinux-utils \
      cpio \
      gzip \
      xz-utils \
      busybox-static \
      fakeroot \
      gettext-base \
      python3 \
    && rm -rf /var/lib/apt/lists/*

# Workspace. The host wrapper runs the container as the invoking user
# (`docker run --user`), so /work is writable by any uid.
RUN mkdir /work && chmod 1777 /work
WORKDIR /work

# Copy in builder scripts. The host wrapper bind-mounts /out and /cache.
COPY build-inside.sh /usr/local/bin/build-inside.sh
COPY preseed.cfg.template /usr/local/share/llamenos-iso/preseed.cfg.template
COPY render-preseed.sh /usr/local/share/llamenos-iso/render-preseed.sh
COPY late-command.sh /usr/local/share/llamenos-iso/late-command.sh
COPY dropbear-setup.sh /usr/local/share/llamenos-iso/dropbear-setup.sh

RUN chmod +x /usr/local/bin/build-inside.sh /usr/local/share/llamenos-iso/render-preseed.sh

# Unprivileged: nothing here mounts or chroots. build-iso.sh overrides the uid
# with the invoking user's so the bind mounts stay writable. The initrd repack
# needs to recreate the device nodes (dev/console, dev/null) the upstream initrd
# carries, which only root can mknod; fakeroot records them, so the repacked
# archive is byte-identical to the one a root build wrote.
RUN useradd --uid 1000 --no-create-home builder
USER builder

ENTRYPOINT ["fakeroot", "--", "/usr/local/bin/build-inside.sh"]
