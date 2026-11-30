#!/bin/sh
# Build the ffmpeg and ffprobe that ship inside Lumos.app, from the official FFmpeg source.
#
# LGPL only: no --enable-gpl and no --enable-nonfree, and no outside libraries. Video is encoded with
# Apple's VideoToolbox and audio with FFmpeg's own AAC encoder, so nothing GPL is needed. LGPL lets
# Lumos (Apache-2.0) ship these binaries as long as their license and source come with them; see
# LICENSES/ffmpeg/. The source tarball is kept next to the binaries and attached to each release.
#
#   FFMPEG_OUT=dir   build into dir (default target/ffmpeg-<version>)
set -eu
cd "$(dirname "$0")/.."
VERSION=9.1
SHA256=1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433
OUT=${FFMPEG_OUT:-target/ffmpeg-$VERSION}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
if [ -x "$OUT/bin/ffmpeg" ] && [ -x "$OUT/bin/ffprobe" ]; then
  echo "ffmpeg $VERSION already built in $OUT"
  exit 0
fi
TARBALL="$OUT/ffmpeg-$VERSION.tar.xz"
[ -f "$TARBALL" ] || curl -fsSL -o "$TARBALL" "https://ffmpeg.org/releases/ffmpeg-$VERSION.tar.xz"
echo "$SHA256  $TARBALL" | shasum -a 256 -c -

SRC=$(mktemp -d)
trap 'rm -rf "$SRC"' EXIT
tar -xJf "$TARBALL" -C "$SRC"
cd "$SRC/ffmpeg-$VERSION"
# --disable-autodetect keeps random libraries on the build machine out of the binary;
# only macOS's own frameworks (VideoToolbox, AudioToolbox) and zlib are used.
FLAGS="--disable-autodetect --enable-videotoolbox --enable-audiotoolbox --enable-zlib \
  --disable-network --disable-ffplay --disable-doc --disable-debug \
  --enable-static --disable-shared --arch=arm64 --cc=clang \
  --extra-cflags=-mmacosx-version-min=14.0 --extra-ldflags=-mmacosx-version-min=14.0"
# shellcheck disable=SC2086
./configure --prefix="$OUT" $FLAGS
make -j"$(sysctl -n hw.ncpu)"
make install
strip "$OUT/bin/ffmpeg" "$OUT/bin/ffprobe"
rm -rf "$OUT/include" "$OUT/lib" "$OUT/share"
cp COPYING.LGPLv2.1 "$OUT/COPYING.LGPLv2.1"
printf 'FFmpeg %s\nSource: https://ffmpeg.org/releases/ffmpeg-%s.tar.xz (sha256 %s)\nConfigured with: %s\n' \
  "$VERSION" "$VERSION" "$SHA256" "$(echo $FLAGS | tr -s ' ')" > "$OUT/BUILD.txt"
echo "Built ffmpeg $VERSION in $OUT"
