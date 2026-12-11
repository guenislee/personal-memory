#!/usr/bin/env bash
set -euo pipefail

# Prepend common Homebrew / node@24 paths so non-login shells find Node 24+
export PATH="/opt/homebrew/opt/node@24/bin:/usr/local/opt/node@24/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 24+ is required, but 'node' was not found in PATH." >&2
  echo "Install Node 24 on macOS with: brew install node@24 (or nvm install 24)" >&2
  exit 1
fi

NODE_BIN="$(command -v node)"
NODE_VERSION="$("$NODE_BIN" -p "process.versions.node")"
NODE_MAJOR="${NODE_VERSION%%.*}"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "Error: Node.js >= 24 is required (found v$NODE_VERSION at $NODE_BIN)." >&2
  echo "personal-memory relies on Node 24's built-in node:sqlite and Zstd support." >&2
  echo "Upgrade via Homebrew (brew install node@24) or nvm (nvm install 24), then re-run." >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "Error: 'npm' was not found in PATH." >&2
  exit 1
fi
NPM_BIN="$(command -v npm)"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="${PERSONAL_MEMORY_DIR:-$HOME/personal-memory}"
PLUGIN_DIR="$HOME/.gemini/config/plugins/personal-memory"
LAUNCH_DIR="$HOME/Library/LaunchAgents"

mkdir -p "$INSTALL_DIR"
if [ "$SCRIPT_DIR" != "$INSTALL_DIR" ]; then
  rm -rf "$INSTALL_DIR/src" "$INSTALL_DIR/prompts" "$INSTALL_DIR/public" "$INSTALL_DIR/antigravity-plugin"
  cp -R "$SCRIPT_DIR/src" "$INSTALL_DIR/src"
  cp -R "$SCRIPT_DIR/prompts" "$INSTALL_DIR/prompts"
  cp -R "$SCRIPT_DIR/public" "$INSTALL_DIR/public"
  cp -R "$SCRIPT_DIR/antigravity-plugin" "$INSTALL_DIR/antigravity-plugin"
  for f in package.json tsconfig.json Dockerfile docker-compose.yml .gitignore .env.example config.example.json README.md install.sh uninstall.sh; do
    cp "$SCRIPT_DIR/$f" "$INSTALL_DIR/$f"
  done
  chmod +x "$INSTALL_DIR/install.sh" "$INSTALL_DIR/uninstall.sh"
fi

mkdir -p \
  "$INSTALL_DIR/data/digest/personal" \
  "$INSTALL_DIR/data/digest/projects" \
  "$INSTALL_DIR/data/digest/reference" \
  "$INSTALL_DIR/data/digest/archive" \
  "$INSTALL_DIR/data/daily" \
  "$INSTALL_DIR/state" \
  "$INSTALL_DIR/logs"

if [ ! -f "$INSTALL_DIR/.env" ]; then
  cp "$INSTALL_DIR/.env.example" "$INSTALL_DIR/.env"
fi

if [ ! -f "$INSTALL_DIR/config.json" ]; then
  INSTALL_DIR="$INSTALL_DIR" HOME_DIR="$HOME" "$NODE_BIN" -e '
const fs = require("node:fs");
const path = require("node:path");

const installDir = process.env.INSTALL_DIR;
const homeDir = process.env.HOME_DIR;
const example = JSON.parse(
  fs.readFileSync(path.join(installDir, "config.example.json"), "utf8")
);

example.collector.sources.antigravity.dir = path.join(homeDir, ".gemini", "antigravity", "brain");
example.collector.sources.codex.dir = path.join(homeDir, ".codex", "sessions");
example.collector.sources.dsh.dir = path.join(homeDir, ".dsh", "sessions");
example.collector.sources.dsh.enabled = false;

fs.writeFileSync(
  path.join(installDir, "config.json"),
  JSON.stringify(example, null, 2) + "\n",
  "utf8"
);
'
fi

echo "Installing dependencies and building TypeScript in $INSTALL_DIR ..."
(
  cd "$INSTALL_DIR"
  "$NPM_BIN" install --no-fund --no-audit
  "$NPM_BIN" run build
  "$NODE_BIN" dist/cli.js reindex --no-embed
)

echo "Installing Antigravity plugin to $PLUGIN_DIR ..."
mkdir -p "$PLUGIN_DIR/rules"
cp "$SCRIPT_DIR/antigravity-plugin/plugin.json" "$PLUGIN_DIR/plugin.json"
cp "$SCRIPT_DIR/antigravity-plugin/mcp_config.json" "$PLUGIN_DIR/mcp_config.json"
cp "$SCRIPT_DIR/antigravity-plugin/rules/AGENTS.md" "$PLUGIN_DIR/rules/AGENTS.md"

echo "Configuring macOS LaunchAgents in $LAUNCH_DIR ..."
mkdir -p "$LAUNCH_DIR"

NODE_DIR="$(dirname "$NODE_BIN")"
SERVICE_PATH="$NODE_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
UID_NUM="$(id -u)"

write_and_load_plist() {
  local label="$1"
  local plist_path="$LAUNCH_DIR/$label.plist"
  local content="$2"

  printf '%s\n' "$content" > "$plist_path"
  if command -v launchctl >/dev/null 2>&1; then
    launchctl bootout "gui/$UID_NUM" "$plist_path" >/dev/null 2>&1 || true
    if ! launchctl bootstrap "gui/$UID_NUM" "$plist_path" >/dev/null 2>&1; then
      launchctl unload "$plist_path" >/dev/null 2>&1 || true
      launchctl load -w "$plist_path" >/dev/null 2>&1 || true
    fi
  fi
}

write_and_load_plist "com.personal-memory.server" "<?xml version=\"1.0\" encoding=\"UTF-8\"?>
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">
<plist version=\"1.0\">
<dict>
  <key>Label</key>
  <string>com.personal-memory.server</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>dist/cli.js</string>
    <string>serve</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$INSTALL_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$SERVICE_PATH</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$INSTALL_DIR/logs/server.out.log</string>
  <key>StandardErrorPath</key>
  <string>$INSTALL_DIR/logs/server.err.log</string>
</dict>
</plist>"

write_and_load_plist "com.personal-memory.collect" "<?xml version=\"1.0\" encoding=\"UTF-8\"?>
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">
<plist version=\"1.0\">
<dict>
  <key>Label</key>
  <string>com.personal-memory.collect</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>dist/cli.js</string>
    <string>collect</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$INSTALL_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$SERVICE_PATH</string>
  </dict>
  <key>StartInterval</key>
  <integer>900</integer>
  <key>StandardOutPath</key>
  <string>$INSTALL_DIR/logs/collect.out.log</string>
  <key>StandardErrorPath</key>
  <string>$INSTALL_DIR/logs/collect.err.log</string>
</dict>
</plist>"

write_and_load_plist "com.personal-memory.consolidate" "<?xml version=\"1.0\" encoding=\"UTF-8\"?>
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">
<plist version=\"1.0\">
<dict>
  <key>Label</key>
  <string>com.personal-memory.consolidate</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>dist/cli.js</string>
    <string>consolidate</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$INSTALL_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$SERVICE_PATH</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>3</integer>
    <key>Minute</key>
    <integer>30</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>$INSTALL_DIR/logs/consolidate.out.log</string>
  <key>StandardErrorPath</key>
  <string>$INSTALL_DIR/logs/consolidate.err.log</string>
</dict>
</plist>"

SERVER_OK=0
if command -v curl >/dev/null 2>&1; then
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fsS "http://127.0.0.1:2433/health" >/dev/null 2>&1; then
      SERVER_OK=1
      break
    fi
    sleep 1
  done
fi

echo ""
echo "========================================"
echo "Personal Memory installed successfully!"
echo "  Project dir:   $INSTALL_DIR"
echo "  Plugin dir:    $PLUGIN_DIR"
echo "  Web UI:        http://127.0.0.1:2433"
echo "  MCP endpoint:  http://127.0.0.1:2433/mcp"
if [ "$SERVER_OK" -eq 1 ]; then
  echo "  Health check:  OK (http://127.0.0.1:2433/health)"
else
  echo "  Health check:  pending (check $INSTALL_DIR/logs/server.err.log if needed)"
fi
echo "========================================"
echo ""
echo "Optional but recommended next steps:"
echo "  1. To enable automatic background collection/consolidation (and optional vector search),"
echo "     edit $INSTALL_DIR/.env and set LLM_API_KEY (Gemini or OpenAI-compatible)."
echo "     After editing .env, restart the server:"
echo "       launchctl kickstart -k gui/$UID_NUM/com.personal-memory.server"
echo "  2. Restart Antigravity (or check 'Personal Memory' in Customizations)."
echo "  3. Ask Antigravity to run memory_index to verify MCP connectivity."
