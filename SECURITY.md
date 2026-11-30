# Security policy

## Reporting a problem

Please **don't** open a public issue for a security problem. Report it privately instead:
[open a private security advisory](https://github.com/CosmicAi-63/Lumos/security/advisories/new). You'll get a reply within a few days, and a fix is released before the problem is made public.

Only the latest release gets security fixes. Update from the popover, or run `npx lumos-recorder`.

## What Lumos does on your Mac

- **Recordings stay local.** Videos, transcripts and settings live on your Mac, in `~/Movies/Lumos` and `~/Library/Application Support/Lumos`. Nothing is uploaded.
- **Network use.** Lumos only goes online to ask GitHub for the latest release, to check for updates.
- **The engine socket** (`engine.sock`, used by the `lumos` CLI and the MCP server) is readable and writable only by your user. Any program running as you can use it to control recordings, the same as it could use your files.
- **Updates** come only from this repo's GitHub releases over HTTPS. Before installing, Lumos checks the download's SHA-256 against GitHub, the app's signature, its bundle ID and its version, and puts the old version back if the swap fails.
