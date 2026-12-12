# Third-party notices: in-app audio (liblinphone)

The Hotline desktop app is free software under the GNU Affero General Public
License, version 3 or later (`licenses/AGPL-3.0.txt`). Its Linux and Windows
installers include the liblinphone SDK, version 5.5.39, for in-app calling
(#1770). That SDK and the libraries it loads are listed below with their
licences. Under the operator's decision on #1770, the app links liblinphone
under the AGPL. The licence texts are in `licenses/`, next to this file.

## Corresponding source

- **This app.** The source for this release is the release tag of the
  repository it was built from: `https://github.com/Llamenos-Hotline/llamenos-platform`.
  That repository is where AGPL §13 sends network users.
- **liblinphone SDK 5.5.39.** The source is `https://gitlab.linphone.org/BC/public/linphone-sdk`
  at tag `5.5.39`, commit `4d00285c92511acbeba7b2c7c9c621599192584f`, with every
  submodule at the commit that tag records.
  - The **Linux** libraries are built from that source by
    `apps/desktop/linphone-sdk-linux-x86_64.Dockerfile`, in this app's
    repository. The build records the exact submodule commits in
    `src-submodules.txt`, inside the pinned SDK tarball.
  - The **Windows** libraries are Belledonne Communications' prebuilt
    `linphone-sdk-win64-5.5.39.zip`, built from the same tag.
  - Both artifacts are pinned by sha256 in `apps/desktop/linphone-sdk-checksums.txt`.

## Libraries shipped

The file names are what the installer contains. The release build refuses to
stage a library that this table does not name
(`scripts/release/stage-linphone-runtime.ts`).

| Component | Linux file | Windows file | Licence | Text |
|---|---|---|---|---|
| liblinphone (Belledonne Communications) | `liblinphone.so.10` | `liblinphone.dll` | AGPL-3.0-or-later | `licenses/AGPL-3.0.txt` |
| mediastreamer2 (Belledonne Communications) | `libmediastreamer2.so.11` | `mediastreamer2.dll` | AGPL-3.0-or-later | `licenses/AGPL-3.0.txt` |
| mediastreamer2 WebRTC AEC plugin (Belledonne Communications; WebRTC authors) | `libmswebrtc.so` | `libmswebrtc.dll` | AGPL-3.0-or-later | `licenses/AGPL-3.0.txt` |
| mediastreamer2 WASAPI plugin (Belledonne Communications) | (not shipped) | `libmswasapi.dll` | AGPL-3.0-or-later | `licenses/AGPL-3.0.txt` |
| oRTP (Belledonne Communications) | `libortp.so.15` | `ortp.dll` | AGPL-3.0-or-later | `licenses/AGPL-3.0.txt` |
| belle-sip (Belledonne Communications) | `libbelle-sip.so.1` | `belle-sip.dll` | GPL-3.0-or-later | `licenses/GPL-3.0.txt` |
| bctoolbox (Belledonne Communications) | `libbctoolbox.so.1` | `bctoolbox.dll` | GPL-3.0-or-later | `licenses/GPL-3.0.txt` |
| belr (Belledonne Communications) | `libbelr.so.1` | `belr.dll` | GPL-3.0-or-later | `licenses/GPL-3.0.txt` |
| belcard (Belledonne Communications) | `libbelcard.so.1` | `belcard.dll` | GPL-3.0-or-later | `licenses/GPL-3.0.txt` |
| bzrtp (Belledonne Communications) | `libbzrtp.so.0` | `bzrtp.dll` | GPL-3.0-or-later | `licenses/GPL-3.0.txt` |
| lime (Belledonne Communications) | `liblime.so.0` | `lime.dll` | GPL-3.0-or-later | `licenses/GPL-3.0.txt` |
| BroadVoice16 floating-point (Broadcom) | `libbv16.so` | `bv16.dll` | LGPL-2.1 | `licenses/LGPL-2.1.txt` |
| decaf / ed448-goldilocks (Cryptography Research) | `libdecaf.so.0` | `decaf.dll` | MIT | `licenses/decaf.txt` |
| GSM 06.10 (TU Berlin) | `libgsm.so` | `gsm.dll` | TU Berlin notice (permissive) | `licenses/gsm.txt` |
| HIDAPI (Signal 11 Software) | `libhidapi-hidraw.so.0` | `hidapi.dll` | BSD-3-Clause (chosen from its licence options) | `licenses/hidapi.txt` |
| JsonCpp | `libjsoncpp.so.25` | `jsoncpp.dll` | MIT | `licenses/jsoncpp.txt` |
| Mbed TLS (`mbedcrypto`, `mbedtls`, `mbedx509`) | `libmbedcrypto.so.16`, `libmbedtls.so.21`, `libmbedx509.so.7` | `mbedcrypto.dll`, `mbedtls.dll`, `mbedx509.dll` | Apache-2.0 (chosen from Apache-2.0 OR GPL-2.0-or-later) | `licenses/Apache-2.0.txt` |
| Opus (Xiph.Org and others) | `libopus.so.0` | `opus.dll` | BSD-3-Clause | `licenses/opus.txt` |
| SOCI | `libsoci_core.so.4.0` | `soci_core_4_0.dll` | BSL-1.0 | `licenses/BSL-1.0.txt` |
| Speex and SpeexDSP (Xiph.Org) | `libspeex.so.6`, `libspeexdsp.so.6` | `speex.dll`, `speexdsp.dll` | BSD-3-Clause | `licenses/speex-speexdsp.txt` |
| SQLite | `libsqlite3.so` | `sqlite3.dll` | Public domain | (none required) |
| libSRTP (Cisco Systems) | `libsrtp2.so.2.7.0` | `srtp2.dll` | BSD-3-Clause | `licenses/libsrtp.txt` |
| Xerces-C++ (Apache Software Foundation) | `libxerces-c.so` | `xerces-c.dll` | Apache-2.0 | `licenses/Apache-2.0.txt`, `licenses/xerces-c-NOTICE.txt` |
| libxml2 | `libxml2.so.2` | `xml2.dll` | MIT | `licenses/libxml2.txt` |
| zlib | `libz.so.1` | `zlib1.dll` | Zlib | `licenses/zlib.txt` |
| ZXing-C++ | (not shipped) | `ZXing.dll` | Apache-2.0 | `licenses/Apache-2.0.txt` |
| libjpeg-turbo | (not shipped) | `jpeg62.dll`, `turbojpeg.dll` | IJG, BSD-3-Clause, Zlib | `licenses/libjpeg-turbo.md` |
| libyuv (The LibYuv Project Authors) | (not shipped) | `yuv.dll` | BSD-3-Clause | `licenses/libyuv.txt` |
| Microsoft Visual C++ runtime | (not shipped) | `MSVCP140.dll`, `VCRUNTIME140.dll`, `VCRUNTIME140_1.dll` | Microsoft Visual C++ Redistributable terms | (distributed app-locally as redistributable code) |

The Windows SDK links three more libraries than the Linux build: ZXing-C++,
libjpeg-turbo and libyuv. They are there for QR and video support, which
the app does not use.

The installer also carries the SDK's runtime resources, under
`linphone-sdk/share/`: the belr grammars, the default sounds and `rootca.pem`.
Dynamically loaded mediastreamer2 filters live under
`linphone-sdk/lib/mediastreamer/plugins/`. They come from the same SDK and are
under the same licences.
