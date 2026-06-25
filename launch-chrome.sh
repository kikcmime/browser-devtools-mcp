#!/bin/bash
# Kinsight Chrome Launcher - starts Chrome with debugging port
# Usage: Put this in your Dock or run it instead of clicking Chrome icon
# After first setup, you never need to restart Chrome again

/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome \
  --remote-debugging-port=9222 \
  --profile-directory="Default" \
  "$@"
