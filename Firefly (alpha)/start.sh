#!/bin/sh
# Firefly launcher for Linux / macOS / Raspberry Pi
cd "$(dirname "$0")"
exec python3 server.py "$@"
