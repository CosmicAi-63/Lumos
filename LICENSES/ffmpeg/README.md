# FFmpeg in Lumos

Lumos.app includes `ffmpeg` and `ffprobe` from [FFmpeg](https://ffmpeg.org) 9.1, in `Lumos.app/Contents/MacOS/`. Lumos runs them as separate programs to put recordings together and export them.

- **License:** GNU Lesser General Public License, version 2.1 or later ([COPYING.LGPLv2.1](COPYING.LGPLv2.1)). This build has no GPL or "nonfree" parts. FFmpeg is © the FFmpeg developers.
- **Source:** the exact source used is attached to every [Lumos release](https://github.com/CosmicAi-63/Lumos/releases) as `ffmpeg-9.1.tar.xz`, and is also at https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz (sha256 `1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433`).
- **How it's built:** [`scripts/build-ffmpeg.sh`](../../scripts/build-ffmpeg.sh), unmodified source, configured with:

  ```
  --disable-autodetect --enable-videotoolbox --enable-audiotoolbox --enable-zlib
  --disable-network --disable-ffplay --disable-doc --disable-debug
  --enable-static --disable-shared --arch=arm64 --cc=clang
  --extra-cflags=-mmacosx-version-min=14.0 --extra-ldflags=-mmacosx-version-min=14.0
  ```

- **Using your own build:** you may replace `Lumos.app/Contents/MacOS/ffmpeg` and `ffprobe` with your own, or point Lumos at another copy with the `LUMOS_FFMPEG` and `LUMOS_FFPROBE` environment variables.
