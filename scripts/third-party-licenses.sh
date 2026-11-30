#!/bin/sh
# Regenerate LICENSES/rust-crates.md: every crate in Cargo.lock and its license.
set -eu
cd "$(dirname "$0")/.."
cargo metadata --format-version 1 --locked | python3 -c '
import json, sys, collections
m = json.load(sys.stdin)
ws = set(m["workspace_members"])
rows = sorted((p["name"], p["version"], p.get("license") or "see crate") for p in m["packages"] if p["id"] not in ws)
c = collections.Counter(r[2] for r in rows)
out = ["# Rust crates in Lumos", "", "Lumos is built from these crates (from `Cargo.lock`). Regenerate with `scripts/third-party-licenses.sh`.", "", "| License | Crates |", "|---|---|"]
out += [f"| {k} | {v} |" for k, v in c.most_common()]
out += ["", "| Crate | Version | License |", "|---|---|---|"] + [f"| {n} | {v} | {l} |" for n, v, l in rows]
open("LICENSES/rust-crates.md", "w").write("\n".join(out) + "\n")
'
echo "Wrote LICENSES/rust-crates.md"
