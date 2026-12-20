#!/usr/bin/env bash
set -euo pipefail

REPO_URL="https://github.com/madhavmongaa/beatcut.git"
INSTALL_DIR="${HOME}/.local/share/beatcut"
BIN_DIR="${HOME}/.local/bin"

echo "==> Installing beatcut..."

# 1. Ensure ffmpeg is available
if ! command -v ffmpeg >/dev/null 2>&1; then
  if command -v brew >/dev/null 2>&1; then
    echo "==> Installing ffmpeg via Homebrew..."
    brew install ffmpeg
  else
    echo "Error: ffmpeg is required. Install Homebrew (https://brew.sh) or ffmpeg first, then re-run." >&2
    exit 1
  fi
fi

# 2. Prefer uv tool install when available, otherwise use an isolated venv
if command -v uv >/dev/null 2>&1; then
  echo "==> Installing beatcut with uv..."
  uv tool install --force "git+${REPO_URL}"
else
  PY=""
  for cand in python3.13 python3.12 python3.11 python3.10 python3; do
    if command -v "$cand" >/dev/null 2>&1; then
      PY="$(command -v "$cand")"
      break
    fi
  done
  if [ -z "$PY" ]; then
    echo "Error: Python 3.10+ is required." >&2
    exit 1
  fi
  echo "==> Creating isolated environment with $PY..."
  mkdir -p "$INSTALL_DIR" "$BIN_DIR"
  "$PY" -m venv "$INSTALL_DIR/venv"
  "$INSTALL_DIR/venv/bin/pip" install --upgrade pip >/dev/null
  "$INSTALL_DIR/venv/bin/pip" install --upgrade "git+${REPO_URL}"
  ln -sf "$INSTALL_DIR/venv/bin/beatcut" "$BIN_DIR/beatcut"
  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *) echo "Note: add $BIN_DIR to your PATH (e.g. export PATH=\"\$HOME/.local/bin:\$PATH\")." ;;
  esac
fi

echo ""
echo "beatcut is installed! Launch the studio UI with:"
echo "  beatcut ui"
