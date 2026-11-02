#!/bin/bash
#
# install-texsync.sh — Set up the texsync:// URL handler
#
# Cmd-click on rendered content in the viewer opens the source file in Zed
# at the corresponding line. This works via a custom URL scheme:
#
#   texsync://file/absolute/path/to/file.tex:42[:column]
#
# Three pieces:
#   1. A Python handler that parses the URL and calls the selected editor
#   2. A minimal macOS app that registers the URL scheme and invokes the script
#   3. Registration with Launch Services so macOS knows to route texsync:// URLs
#
# Prerequisites: Zed (https://zed.dev) installed at /usr/local/bin/zed
#
# Usage:
#   ./scripts/install-texsync.sh [--editor CMD] [--source-host HOST]
#
# Options:
#   --editor CMD   Use CMD instead of zed (e.g. "code" for VS Code)
#   --source-host HOST   Resolve daemon paths only through this existing NFS host

set -euo pipefail

EDITOR_CMD="${EDITOR_CMD:-/usr/local/bin/zed}"
SOURCE_HOST=""
APP_DIR="$HOME/Applications/texsync.app"
SCRIPT_PATH="$HOME/bin/texsync-url.sh"

# Parse args
while [[ $# -gt 0 ]]; do
  case "$1" in
    --editor) EDITOR_CMD="$2"; shift 2 ;;
    --source-host) SOURCE_HOST="$2"; shift 2 ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

# Resolve editor to absolute path if needed
if [[ "$EDITOR_CMD" != /* ]]; then
  EDITOR_CMD="$(which "$EDITOR_CMD" 2>/dev/null || echo "$EDITOR_CMD")"
fi

echo "Installing texsync:// URL handler..."
echo "  Editor: $EDITOR_CMD"
echo "  App:    $APP_DIR"
echo "  Script: $SCRIPT_PATH"
if [[ -n "$SOURCE_HOST" ]]; then echo "  Source host: $SOURCE_HOST"; fi

# --- 1. Install the URL handler script ---

mkdir -p "$(dirname "$SCRIPT_PATH")"

# Keep the handler portable to an editing machine that sees the linked
# checkout through an existing NFS mount, rather than the daemon's path.
python3 - "$EDITOR_CMD" "$SCRIPT_PATH" "$(dirname "$0")/texsync-url.py" "$SOURCE_HOST" <<'PY'
import json, pathlib, sys
editor, destination, template, source_host = sys.argv[1:]
source = pathlib.Path(template).read_text()
source = source.replace('#!/usr/bin/env python3', '#!' + sys.executable, 1)
source = source.replace('EDITOR_COMMAND = "zed"', 'EDITOR_COMMAND = ' + json.dumps(editor), 1)
source = source.replace('SOURCE_HOST = None', 'SOURCE_HOST = ' + repr(source_host or None), 1)
pathlib.Path(destination).write_text(source)
PY
chmod +x "$SCRIPT_PATH"

# --- 2. Build the macOS app bundle ---

# Swift source — minimal URL scheme handler
SWIFT_SRC=$(mktemp /tmp/texsync.XXXXXX.swift)
cat > "$SWIFT_SRC" << SWIFT
import Cocoa

class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationWillFinishLaunching(_ notification: Notification) {
        NSAppleEventManager.shared().setEventHandler(
            self,
            andSelector: #selector(handleURL(_:withReply:)),
            forEventClass: AEEventClass(kInternetEventClass),
            andEventID: AEEventID(kAEGetURL)
        )
    }

    @objc func handleURL(_ event: NSAppleEventDescriptor, withReply reply: NSAppleEventDescriptor) {
        guard let urlString = event.paramDescriptor(forKeyword: AEKeyword(keyDirectObject))?.stringValue else { return }
        let task = Process()
        task.launchPath = "$SCRIPT_PATH"
        task.arguments = [urlString]
        try? task.run()
        // Quit after a short delay to avoid lingering
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
            NSApp.terminate(nil)
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {}
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
SWIFT

# Compile
rm -rf "$APP_DIR"
mkdir -p "$APP_DIR/Contents/MacOS"

echo "  Compiling Swift..."
swiftc -o "$APP_DIR/Contents/MacOS/texsync" "$SWIFT_SRC" \
  -framework Cocoa -O 2>/dev/null

rm "$SWIFT_SRC"

# Info.plist
cat > "$APP_DIR/Contents/Info.plist" << 'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key>
    <string>texsync</string>
    <key>CFBundleIdentifier</key>
    <string>com.skip.texsync</string>
    <key>CFBundleName</key>
    <string>texsync</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleVersion</key>
    <string>1.0</string>
    <key>CFBundleURLTypes</key>
    <array>
        <dict>
            <key>CFBundleURLName</key>
            <string>TeX Sync</string>
            <key>CFBundleURLSchemes</key>
            <array>
                <string>texsync</string>
            </array>
        </dict>
    </array>
    <key>LSBackgroundOnly</key>
    <true/>
</dict>
</plist>
PLIST

# --- 3. Register with Launch Services ---

echo "  Registering URL scheme..."
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -R "$APP_DIR"

echo ""
echo "Done. Test with:"
echo "  open 'texsync://file/tmp/test.tex:1'"
