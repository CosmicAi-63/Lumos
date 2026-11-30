#!/usr/bin/env node
// Install or update Lumos.app from the latest GitHub release: download the zip, check it, put it where
// Lumos is already installed (or /Applications, or ~/Applications), and open it. No dependencies; uses macOS's own ditto and codesign.
'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ZIP_URL = 'https://github.com/CosmicAi-63/Lumos/releases/latest/download/Lumos-macos-arm64.zip';
const BUNDLE_ID = 'dev.lumos.app';

const say = (msg) => console.log(`lumos: ${msg}`);
function fail(msg) {
  console.error(`lumos: ${msg}`);
  process.exit(1);
}
const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const ok = (cmd, args) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;

function checkMac() {
  if (process.platform !== 'darwin') fail('Lumos runs on macOS only for now.');
  // Node under Rosetta reports x64, so ask the hardware.
  const arm = process.arch === 'arm64' || (() => { try { return run('sysctl', ['-n', 'hw.optional.arm64']) === '1'; } catch (_) { return false; } })();
  if (!arm) fail('Lumos needs an Apple Silicon Mac (M1 or newer).');
  const major = Number(run('sw_vers', ['-productVersion']).split('.')[0]);
  if (major < 14) fail('Lumos needs macOS 14 (Sonoma) or later.');
}

function writable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch (_) {
    return false;
  }
}

async function download(dest) {
  say('downloading the latest Lumos…');
  const res = await fetch(ZIP_URL, { redirect: 'follow' });
  if (!res.ok) fail(`download failed (${res.status} ${res.statusText}).`);
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}

function plist(app, key) {
  return run('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, path.join(app, 'Contents/Info.plist')]);
}

// Every installed Lumos.app on this Mac. Spotlight finds copies in odd places; the two Applications
// folders are checked directly, one level deep, in case Spotlight is off or hasn't indexed them. Copies in a
// mounted DMG, the Trash, a temp folder or a Rust build folder (target/) don't count.
function installedCopies() {
  const found = new Set();
  // Also one folder down (~/Applications/Something/Lumos.app), which Spotlight doesn't always index.
  for (const dir of ['/Applications', path.join(os.homedir(), 'Applications')]) {
    const app = path.join(dir, 'Lumos.app');
    if (fs.existsSync(app)) found.add(app);
    let subs = [];
    try { subs = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) {}
    for (const d of subs) {
      const nested = path.join(dir, d.name, 'Lumos.app');
      if (d.isDirectory() && !d.name.endsWith('.app') && fs.existsSync(nested)) found.add(nested);
    }
  }
  try {
    for (const p of run('mdfind', [`kMDItemCFBundleIdentifier == '${BUNDLE_ID}'`]).split('\n')) {
      if (p.endsWith('.app') && !p.startsWith('/Volumes/') && !p.includes('/.Trash/') && !p.startsWith(os.tmpdir()) && !p.startsWith('/private/') && !p.includes('/target/')) found.add(p);
    }
  } catch (_) { /* Spotlight off */ }
  return [...found].filter((p) => { try { return plist(p, 'CFBundleIdentifier') === BUNDLE_ID; } catch (_) { return false; } });
}

// Where to put the new Lumos: LUMOS_INSTALL_DIR if set; else over the copy that's already installed,
// so updating never leaves an old copy behind to be opened by mistake; else /Applications, or
// ~/Applications when /Applications isn't writable.
function chooseTarget(copies) {
  if (process.env.LUMOS_INSTALL_DIR) return path.join(process.env.LUMOS_INSTALL_DIR, 'Lumos.app');
  const home = path.join(os.homedir(), 'Applications');
  const main = copies.find((p) => path.dirname(p) === '/Applications' || path.dirname(p) === home);
  if (main) return main;
  return path.join(writable('/Applications') ? '/Applications' : home, 'Lumos.app');
}

function quitRunning() {
  if (!ok('pgrep', ['-x', 'Lumos'])) return;
  say('quitting the running Lumos…');
  ok('osascript', ['-e', 'tell application id "dev.lumos.app" to quit']);
  for (let i = 0; i < 100 && ok('pgrep', ['-x', 'Lumos']); i++) spawnSync('sleep', ['0.1']);
  if (ok('pgrep', ['-x', 'Lumos'])) fail('Lumos is still running. Quit it from the menu bar (power button), then run this again.');
}

async function main() {
  checkMac();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'lumos-install-'));
  try {
    const zip = path.join(work, 'Lumos.zip');
    await download(zip);
    run('ditto', ['-x', '-k', zip, path.join(work, 'x')]);
    const fresh = path.join(work, 'x', 'Lumos.app');
    if (!fs.existsSync(fresh)) fail('the download did not contain Lumos.app.');
    if (!ok('codesign', ['--verify', '--deep', '--strict', fresh])) fail("the app's signature did not check out.");
    if (plist(fresh, 'CFBundleIdentifier') !== BUNDLE_ID) fail('the download is not Lumos.');
    const version = plist(fresh, 'CFBundleShortVersionString');

    const copies = installedCopies();
    const target = chooseTarget(copies);
    const dir = path.dirname(target);
    if (!writable(dir)) fail(`can't write to ${dir}. Move Lumos.app to your Applications folder, or run this with sudo.`);
    quitRunning();
    if (fs.existsSync(target)) {
      let was = 'unknown';
      try { was = plist(target, 'CFBundleShortVersionString'); } catch (_) {}
      say(`replacing ${target} (was ${was})`);
      fs.rmSync(target, { recursive: true, force: true });
    }
    // ditto, not a rename: the temp folder may be on another volume.
    fs.mkdirSync(dir, { recursive: true });
    run('ditto', [fresh, target]);
    ok('xattr', ['-dr', 'com.apple.quarantine', target]);
    say(`installed Lumos ${version} in ${dir}`);
    const others = copies.filter((p) => p !== target);
    if (others.length) {
      say('other copies of Lumos are still on this Mac. Move them to the Trash so you don\'t open an old one by mistake:');
      for (const p of others) {
        let v = 'unknown version';
        try { v = plist(p, 'CFBundleShortVersionString'); } catch (_) {}
        say(`  ${p} (${v})`);
      }
    }

    // Lumos 0.3.0 and later bundle ffmpeg; older releases need it installed.
    const bundled = fs.existsSync(path.join(target, 'Contents/MacOS/ffmpeg'));
    const onPath = ok('/bin/sh', ['-c', 'command -v ffmpeg']) || ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].some((p) => fs.existsSync(p));
    if (!bundled && !onPath) say('This Lumos needs ffmpeg to save recordings. Install it with: brew install ffmpeg');

    if (!process.env.LUMOS_NO_OPEN) {
      ok('open', [target]);
      say('Lumos is in your menu bar (top right). Click its icon to start.');
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((e) => fail(e && e.message ? e.message : String(e)));
