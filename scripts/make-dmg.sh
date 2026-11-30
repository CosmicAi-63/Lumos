#!/bin/sh
# Build a release Lumos.app and package it two ways in dist/:
#   Lumos-macos-arm64.dmg  for people: the app and an Applications shortcut to drag it onto
#   Lumos-macos-arm64.zip  for the in-app updater and the npm installer (ditto keeps the signature)
set -eu
cd "$(dirname "$0")/.."
ARCH=$(uname -m)
DMG="dist/Lumos-macos-$ARCH.dmg"
ZIP="dist/Lumos-macos-$ARCH.zip"
STAGE=$(mktemp -d)
RELEASE=1 DEST="$STAGE" scripts/make-app.sh
mkdir -p dist
rm -f "$ZIP"
ditto -c -k --keepParent "$STAGE/Lumos.app" "$ZIP"
ln -s /Applications "$STAGE/Applications"
mkdir -p dist
rm -f "$DMG"
hdiutil create -volname Lumos -srcfolder "$STAGE" -fs HFS+ -format UDZO -ov "$DMG" >/dev/null
rm -rf "$STAGE"
echo "Built $DMG and $ZIP"
