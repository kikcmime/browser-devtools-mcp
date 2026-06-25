#!/bin/bash
# Kinsight Browser Launcher - starts Chrome or Edge with debugging port
# Usage: ./launch-browser.sh [chrome|edge]
# First time: copies your profile to a separate directory so CDP works
# After that: just use this instead of clicking the browser icon

set -e

CDP_PORT=9222
BROWSER="${1:-chrome}"

case "$BROWSER" in
  chrome)
    APP="/Applications/Google Chrome.app"
    EXEC="Google Chrome"
    SRC_PROFILE="$HOME/Library/Application Support/Google/Chrome"
    ;;
  edge)
    APP="/Applications/Microsoft Edge.app"
    EXEC="Microsoft Edge"
    SRC_PROFILE="$HOME/Library/Application Support/Microsoft Edge"
    ;;
  *)
    echo "Usage: ./launch-browser.sh [chrome|edge]"
    exit 1
    ;;
esac

if [ ! -d "$APP" ]; then
  echo "$BROWSER is not installed"
  exit 1
fi

# CDP requires a non-default data directory
# We create a linked copy of the user's profile
DEBUG_PROFILE="/tmp/kinsight-${BROWSER}-profile"

if [ ! -d "$DEBUG_PROFILE" ]; then
  echo "Setting up debug profile (first time only)..."
  mkdir -p "$DEBUG_PROFILE"
  # Symlink key directories from real profile to preserve login state
  if [ -d "$SRC_PROFILE/Default" ]; then
    for item in Default Local\ State Login\ Data Preferences; do
      if [ -e "$SRC_PROFILE/$item" ]; then
        ln -s "$SRC_PROFILE/$item" "$DEBUG_PROFILE/" 2>/dev/null || true
      fi
    done
  fi
  echo "✓ Debug profile ready at $DEBUG_PROFILE"
fi

# Gracefully quit browser
echo "Closing $BROWSER..."
osascript -e "tell application \"$EXEC\" to quit" 2>/dev/null
sleep 3

if pgrep -x "$EXEC" > /dev/null 2>&1; then
  killall -9 "$EXEC" 2>/dev/null
  sleep 2
fi

# Relaunch with debugging port + separate data dir
echo "Starting $BROWSER with debugging port $CDP_PORT..."
"$APP/Contents/MacOS/$EXEC" \
  --remote-debugging-port=$CDP_PORT \
  --user-data-dir="$DEBUG_PROFILE" \
  &

sleep 5

if /usr/bin/curl -s http://localhost:$CDP_PORT/json/version > /dev/null 2>&1; then
  echo "✓ $BROWSER ready, CDP on port $CDP_PORT"
else
  echo "! Still starting, try: curl http://localhost:$CDP_PORT/json/version"
fi
