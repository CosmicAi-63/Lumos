# lumos-recorder

Installs [Lumos](https://github.com/CosmicAi-63/Lumos), the open-source screen and camera recorder, on your Mac.

```bash
npx lumos-recorder
```

It downloads the latest release from GitHub, puts `Lumos.app` in `/Applications` (or `~/Applications` if that folder isn't writable) and opens it. Run it again any time to update.

Needs macOS 14 or later on Apple Silicon, and [ffmpeg](https://ffmpeg.org) (`brew install ffmpeg`).
