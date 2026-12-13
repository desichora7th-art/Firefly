#!/usr/bin/env bash
# ============================================================
#  Firefly prerequisite installer - Python 3 + Node.js
#  Detects the OS and installs Python 3 and Node.js + npm.
#
#  Supports:
#    Linux: Debian/Ubuntu/Mint, Fedora/RHEL/Rocky/Alma/Alibaba,
#           Arch/Manjaro, openSUSE, Alpine
#    macOS: via Homebrew
#
#  Usage:
#      bash install.sh
#  Rehearsal (prints what it would run, installs nothing):
#      DRY_RUN=1 bash install.sh
# ============================================================
set -u

DRY_RUN="${DRY_RUN:-0}"
OS_RELEASE="${OS_RELEASE:-/etc/os-release}"   # override only for testing

say()  { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[OK]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[WARN]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[ERROR]\033[0m %s\n' "$*" >&2; exit 1; }

# run "cmd args..." - print the command, execute it unless DRY_RUN=1
run() {
    printf '    $ %s\n' "$*"
    if [ "$DRY_RUN" != "1" ]; then
        "$@" || die "command failed: $*"
    fi
}

# ------------------------------------------------------------
# 1. Privileges (package managers need root; macOS brew does not)
# ------------------------------------------------------------
SUDO=""
if [ "$(id -u)" -ne 0 ]; then
    if command -v sudo >/dev/null 2>&1; then
        SUDO="sudo"
    else
        die "You are not root and 'sudo' was not found. Run this script as root (e.g. 'su -' then 'bash install.sh')."
    fi
fi

# ------------------------------------------------------------
# 2. OS detection
# ------------------------------------------------------------
OS_NAME="unknown"
OS_ID=""
OS_LIKE=""
if [ -r "$OS_RELEASE" ]; then
    # shellcheck disable=SC1090
    . "$OS_RELEASE" 2>/dev/null || true
    OS_ID="${ID:-}"
    OS_LIKE="${ID_LIKE:-}"
    OS_NAME="${PRETTY_NAME:-${NAME:-unknown}}"
fi

# ------------------------------------------------------------
# 3. Package manager detection (first match wins)
#    FORCE_PM=dnf|pacman|... overrides detection (debug/testing)
# ------------------------------------------------------------
PM="${FORCE_PM:-}"
if [ -z "$PM" ]; then
    for m in apt-get dnf yum pacman zypper apk brew; do
        if command -v "$m" >/dev/null 2>&1; then PM="$m"; break; fi
    done
fi

say "Detected OS: $OS_NAME (ID=${OS_ID:-?}, ID_LIKE=${OS_LIKE:-?})"
say "Package manager: ${PM:-none found}"
echo

[ -n "$PM" ] || die "No supported package manager found (apt-get / dnf / yum / pacman / zypper / apk / brew). Install python3 and nodejs with your distro's tool, then re-run."

case "$PM" in
    apt-get|dnf|yum|pacman|zypper|apk|brew) ;;
    *) die "Unsupported package manager: $PM" ;;
esac

# ------------------------------------------------------------
# 4. Install per package manager
# ------------------------------------------------------------
case "$PM" in
    apt-get)
        say "Installing python3, pip, nodejs, npm via apt (Debian/Ubuntu family)..."
        run $SUDO apt-get update
        run $SUDO apt-get install -y python3 python3-pip ca-certificates curl nodejs npm
        warn "Distro repos may ship an older Node.js. If you need a newer one, see https://github.com/nodesource/distributions (manual install)."
        ;;
    dnf)
        say "Installing python3, pip, nodejs, npm via dnf (Fedora/RHEL family)..."
        run $SUDO dnf install -y python3 python3-pip nodejs npm
        ;;
    yum)
        say "Installing python3, pip, nodejs, npm via yum (older RHEL family)..."
        run $SUDO yum install -y python3 python3-pip nodejs npm
        ;;
    pacman)
        say "Installing python, pip, nodejs, npm via pacman (Arch family)..."
        run $SUDO pacman -Sy --noconfirm python python-pip nodejs npm
        ;;
    zypper)
        say "Installing python3, pip, nodejs, npm via zypper (openSUSE)..."
        run $SUDO zypper --non-interactive install python3 python3-pip nodejs npm
        ;;
    apk)
        say "Installing python3, pip, nodejs, npm via apk (Alpine)..."
        run $SUDO apk add python3 py3-pip nodejs npm
        ;;
    brew)
        say "Installing python and node via Homebrew (macOS)..."
        run brew install python node
        ;;
esac

# ------------------------------------------------------------
# 5. Verify
# ------------------------------------------------------------
if [ "$DRY_RUN" = "1" ]; then
    say "Dry run complete - nothing was installed or changed."
    exit 0
fi

echo
say "Checking installed versions..."
if command -v python3 >/dev/null 2>&1; then
    ok "python3: $(python3 --version 2>&1)"
elif command -v python >/dev/null 2>&1; then
    ok "python:  $(python --version 2>&1)"
else
    warn "python3 not found on PATH - open a NEW terminal and try again."
fi
if command -v node >/dev/null 2>&1; then
    ok "node:    $(node --version 2>&1)"
else
    warn "node not found on PATH - open a NEW terminal and try again."
fi

echo
say "All set! To start Firefly:  python3 server.py"
