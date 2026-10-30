#!/bin/sh
# Native dependency for the standalone Classroom materializer. The deployment
# supplies a fresh candidate-local directory; nothing is installed globally.
set -eu
export PATH=/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin
export MACOSX_DEPLOYMENT_TARGET=14.0
if [ "$#" -ne 1 ] || [ "$(uname -s)" != Darwin ] || [ "$(uname -m)" != arm64 ]; then
  printf '%s\n' 'Usage: build-classroom-audio.sh <fresh-build-directory> (Darwin ARM64)' >&2
  exit 1
fi
if [ -e "$1" ] || [ -L "$1" ]; then
  printf '%s\n' 'Classroom audio dependency requires a fresh build directory.' >&2
  exit 1
fi
mkdir -p "$1"
AUDIO_BUILD_ROOT=$(cd "$1" && pwd -P)
AUDIO_PREFIX="$AUDIO_BUILD_ROOT/prefix"
cd "$AUDIO_BUILD_ROOT"
FFMPEG_ARCHIVE=ffmpeg-9.0.2.tar.xz
OPUS_ARCHIVE=opus-1.6.1.tar.gz
FFMPEG_SHA256=8c3850283eb25fa026482078a04051e0be17347b09ef81a0849bec15a96e002e
OPUS_SHA256=6ffcb593207be92584df15b32466ed64bbec99109f007c82205f0194572411a1

# STAGED SOURCES ARE THE NORMAL PATH, AND THE NETWORK IS THE FALLBACK.
# A deploy that fetches from a third-party host every time stops whenever that
# host does. On 2026-10-30 ffmpeg.org stopped completing TLS handshakes --
# `curl: (28) SSL connection timeout`, reproducible from two machines, while
# xiph.org was fine -- and every deploy on this box failed here, for changes
# that had nothing to do with audio.
#
# A staged copy is used only when it matches the pin below. "Present" is not
# good enough: that would trade a loud network failure for a silent wrong
# binary. A staged file that fails its pin is ignored and said so, rather than
# failing the deploy, so one bad file cannot wedge every future deploy.
AUDIO_CANDIDATE=$(cd "$AUDIO_BUILD_ROOT/../../../.." 2>/dev/null && pwd -P) || AUDIO_CANDIDATE=
AUDIO_DEPLOY_ROOT=${AUDIO_CANDIDATE:+$(dirname "$AUDIO_CANDIDATE")}

audio_stage_from() { # <archive> <sha256> <directory>
  [ -n "$3" ] && [ -f "$3/$1" ] || return 1
  if ! printf '%s  %s\n' "$2" "$3/$1" | shasum -a 256 -c - >/dev/null 2>&1; then
    printf 'classroom audio: staged %s in %s does not match its pin; ignoring it\n' "$1" "$3" >&2
    return 1
  fi
  cp "$3/$1" "$1"
  printf 'classroom audio: using staged %s from %s\n' "$1" "$3" >&2
}

audio_obtain() { # <archive> <sha256> <url>
  for AUDIO_SOURCE_DIR in \
    ${CLASSROOM_AUDIO_SOURCE_DIR:+"$CLASSROOM_AUDIO_SOURCE_DIR"} \
    ${AUDIO_DEPLOY_ROOT:+"$AUDIO_DEPLOY_ROOT/config/classroom-audio-sources"}
  do
    audio_stage_from "$1" "$2" "$AUDIO_SOURCE_DIR" && return 0
  done
  printf 'classroom audio: no staged %s; falling back to %s\n' "$1" "$3" >&2
  curl --fail --location --retry 2 --connect-timeout 15 --max-time 180 -o "$1" "$3"
}

audio_obtain "$FFMPEG_ARCHIVE" "$FFMPEG_SHA256" https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz
audio_obtain "$OPUS_ARCHIVE" "$OPUS_SHA256" https://downloads.xiph.org/releases/opus/opus-1.6.1.tar.gz
# Whatever route supplied them, both archives face the same pin before use.
printf '%s\n' \
  "$FFMPEG_SHA256  $FFMPEG_ARCHIVE" \
  "$OPUS_SHA256  $OPUS_ARCHIVE" | shasum -a 256 -c -
tar -xf opus-1.6.1.tar.gz
tar -xf ffmpeg-9.0.2.tar.xz
(
  cd opus-1.6.1
  CONFIG_SITE=/dev/null CC=/usr/bin/clang CXX=/usr/bin/clang++ \
    CFLAGS='-O2 -mmacosx-version-min=14.0' LDFLAGS='-mmacosx-version-min=14.0' \
    ./configure --prefix="$AUDIO_PREFIX" --disable-shared --enable-static \
    --disable-doc --disable-extra-programs --disable-asm --disable-intrinsics
  make -j1
  make install
)
(
  cd ffmpeg-9.0.2
  PKG_CONFIG_PATH= PKG_CONFIG_LIBDIR="$AUDIO_PREFIX/lib/pkgconfig" \
    ./configure --prefix="$AUDIO_PREFIX" --cc=/usr/bin/clang --cxx=/usr/bin/clang++ \
    --extra-cflags=-mmacosx-version-min=14.0 --extra-ldflags=-mmacosx-version-min=14.0 \
    --pkg-config=/opt/homebrew/bin/pkg-config --pkg-config-flags=--static \
    --disable-autodetect --disable-everything --disable-asm --disable-shared \
    --enable-static --disable-doc --disable-debug --disable-network \
    --disable-avdevice --disable-swscale --disable-programs \
    --enable-ffmpeg --enable-ffprobe --enable-libopus \
    --enable-decoder=aac,aac_fixed,alac,flac,mp3,mp3float,opus,vorbis,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_f64le \
    --enable-encoder=libopus,pcm_s16le --enable-parser=aac,opus,vorbis,mpegaudio,flac \
    --enable-demuxer=matroska,mov,ogg,wav --enable-muxer=webm,null,pcm_s16le \
    --enable-protocol=file,pipe --enable-filter=aresample,aformat,anull,atrim,asetpts
  make -j1
  make install
)
mkdir -p "$AUDIO_PREFIX/share/licenses/classroom-audio" "$AUDIO_PREFIX/share/sources"
cp ffmpeg-9.0.2/LICENSE.md "$AUDIO_PREFIX/share/licenses/classroom-audio/FFmpeg-LICENSE.md"
cp ffmpeg-9.0.2/COPYING.LGPLv2.1 "$AUDIO_PREFIX/share/licenses/classroom-audio/FFmpeg-COPYING.LGPLv2.1"
cp opus-1.6.1/COPYING "$AUDIO_PREFIX/share/licenses/classroom-audio/Opus-COPYING"
cp ffmpeg-9.0.2.tar.xz opus-1.6.1.tar.gz "$AUDIO_PREFIX/share/sources/"
for AUDIO_PROGRAM in ffmpeg ffprobe; do
  AUDIO_EXECUTABLE="$AUDIO_PREFIX/bin/$AUDIO_PROGRAM"
  file -b "$AUDIO_EXECUTABLE" | grep -F 'Mach-O 64-bit executable arm64'
  "$AUDIO_EXECUTABLE" -hide_banner -version > "$AUDIO_PREFIX/$AUDIO_PROGRAM-version.txt" 2>&1
  grep -F "$AUDIO_PROGRAM version 9.0.2" "$AUDIO_PREFIX/$AUDIO_PROGRAM-version.txt"
  if grep -E -- '--enable-(gpl|nonfree)' "$AUDIO_PREFIX/$AUDIO_PROGRAM-version.txt"; then
    printf '%s\n' 'Classroom audio dependency unexpectedly enabled GPL/nonfree components.' >&2
    exit 1
  fi
  otool -L "$AUDIO_EXECUTABLE" > "$AUDIO_PREFIX/$AUDIO_PROGRAM-linkage.txt"
  awk 'NR > 1 && $1 !~ "^(/usr/lib/|/System/Library/)" { print; exit 1 }' \
    "$AUDIO_PREFIX/$AUDIO_PROGRAM-linkage.txt"
done
"$AUDIO_PREFIX/bin/ffmpeg" -hide_banner -L > "$AUDIO_PREFIX/license-output.txt" 2>&1
grep -F 'GNU Lesser General Public' "$AUDIO_PREFIX/license-output.txt"
grep -F 'version 2.1' "$AUDIO_PREFIX/license-output.txt"
"$AUDIO_PREFIX/bin/ffmpeg" -hide_banner -encoders > "$AUDIO_PREFIX/encoders.txt" 2>&1
grep -E '[[:space:]]libopus[[:space:]]' "$AUDIO_PREFIX/encoders.txt"
shasum -a 256 "$AUDIO_PREFIX/bin/ffmpeg" "$AUDIO_PREFIX/bin/ffprobe"
printf '%s\n' 'Classroom audio dependency built and verified from pinned sources.'
