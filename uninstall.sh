#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="${PERSONAL_MEMORY_DIR:-$HOME/personal-memory}"
PLUGIN_DIR="$HOME/.gemini/config/plugins/personal-memory"
LAUNCH_DIR="$HOME/Library/LaunchAgents"
UID_NUM="$(id -u)"

echo "Unloading macOS LaunchAgents..."
for label in com.personal-memory.server com.personal-memory.collect com.personal-memory.consolidate; do
  plist="$LAUNCH_DIR/$label.plist"
  if [ -f "$plist" ]; then
    launchctl bootout "gui/$UID_NUM" "$plist" >/dev/null 2>&1 || true
    launchctl unload "$plist" >/dev/null 2>&1 || true
    rm -f "$plist"
    echo "  Removed $plist"
  fi
done

if [ -d "$PLUGIN_DIR" ]; then
  rm -rf "$PLUGIN_DIR"
  echo "Removed Antigravity plugin: $PLUGIN_DIR"
fi

echo ""
echo "Uninstall complete."
echo "Your Markdown notes were NOT deleted and remain safely stored at:"
echo "  $INSTALL_DIR/data"
echo "If you want to remove everything completely, delete $INSTALL_DIR manually."
