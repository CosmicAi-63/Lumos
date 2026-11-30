# Licenses

Lumos itself is licensed under the [Apache License 2.0](Apache-2.0.txt) (the same text as [`LICENSE`](../LICENSE) at the top of the repo).

It also includes or builds on work by others:

| What | Where it's used | License |
|---|---|---|
| [Regen Icons](MIT-Regen-Icons.txt) | Header icons in the menu-bar popover (`crates/lumos-app/ui/menu.js`) | MIT |
| Rust crates | Compiled into the app, CLI and engine | Mostly MIT and Apache-2.0; full list in [rust-crates.md](rust-crates.md) |
| [FFmpeg](ffmpeg/README.md) 9.1 (`ffmpeg`, `ffprobe`) | Bundled in Lumos.app to save and export recordings | LGPL-2.1-or-later; [source and build details](ffmpeg/README.md) |

Not included in Lumos, so not covered here:

- **Whisper models** for transcripts, which you download yourself. Each model carries its own license.
