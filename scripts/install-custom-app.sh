#!/usr/bin/env bash
# Build this fork and install it as "Node Banana Custom" in /Applications.
# Run from the repo root:  ./scripts/install-custom-app.sh
# Safe to repeat. The original "Node Banana" app is never touched.
set -euo pipefail
cd "$(dirname "$0")/.."

APP_NAME="Node Banana Custom"
TARGET="/Applications/${APP_NAME}.app"

echo "1/5 Checking the code (typecheck)..."
npm run typecheck

echo "2/5 Building the app (a few minutes)..."
npm run electron:package

echo "3/5 Closing ${APP_NAME} if it is open..."
osascript -e "tell application \"${APP_NAME}\" to quit" 2>/dev/null || true
sleep 3

echo "4/5 Installing to ${TARGET}..."
rm -rf "$TARGET"
cp -R "dist-electron/mac-arm64/Node Banana.app" "$TARGET"
codesign --force --deep --sign - "$TARGET"   # local signature so macOS opens it without a prompt
xattr -cr "$TARGET"

echo "5/5 Opening ${APP_NAME}..."
open "$TARGET"
echo "Done."
