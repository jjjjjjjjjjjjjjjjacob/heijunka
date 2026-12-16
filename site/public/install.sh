#!/bin/sh
# heijunka installer.
#
#   curl -fsSL https://heijunka.ai/install.sh | sh
#
# Installs the release binary for this machine into ~/.local/bin. When no release binary fits,
# it installs the npm package with bun, then npm. Then it runs `heijunka version`.
#
# Environment:
#   HEIJUNKA_VERSION      a release tag such as v0.1.0 (default: the latest release)
#   HEIJUNKA_INSTALL_DIR  where the binary goes (default: $HOME/.local/bin)

set -eu

REPO="jjjjjjjjjjjjjjjjacob/heijunka"
BIN_DIR="${HEIJUNKA_INSTALL_DIR:-$HOME/.local/bin}"
installed=""
tmp=""

say() { printf 'heijunka: %s\n' "$*"; }
fail() {
  printf 'heijunka: %s\n' "$*" >&2
  exit 1
}
has() { command -v "$1" >/dev/null 2>&1; }
cleanup() { if [ -n "$tmp" ]; then rm -rf "$tmp"; fi; }
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) fail "unsupported OS $(uname -s): heijunka runs on macOS and Linux." ;;
esac

case "$(uname -m)" in
  arm64 | aarch64) arch=arm64 ;;
  x86_64 | amd64) arch=x64 ;;
  *) arch="" ;;
esac

# An x64 shell under Rosetta on Apple silicon still gets the native binary.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
  arch=arm64
fi

fetch() {
  if has curl; then
    curl -fsSL --retry 2 -o "$2" "$1"
  elif has wget; then
    wget -q -O "$2" "$1"
  else
    return 1
  fi
}

# The latest release tag. /releases/latest redirects to /releases/tag/<tag>, which needs no API token.
latest_tag() {
  if has curl; then
    url=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest" 2>/dev/null) || return 1
    tag=${url##*/}
  elif has wget; then
    tag=$(wget -q -O - "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' | head -n 1)
  else
    return 1
  fi
  case "$tag" in
    v[0-9]*) printf '%s\n' "$tag" ;;
    *) return 1 ;;
  esac
}

# Each step returns on failure: set -e does not apply inside a function called from `if`.
install_release() {
  [ -n "$arch" ] || return 1
  tag=${HEIJUNKA_VERSION:-}
  if [ -z "$tag" ]; then
    tag=$(latest_tag) || return 1
  fi
  case "$tag" in v*) ;; *) tag="v$tag" ;; esac
  asset="heijunka-$tag-$os-$arch.tar.gz"
  tmp=$(mktemp -d 2>/dev/null || mktemp -d -t heijunka) || return 1
  say "downloading $asset"
  fetch "https://github.com/$REPO/releases/download/$tag/$asset" "$tmp/$asset" || {
    say "release $tag has no $os-$arch binary"
    return 1
  }
  tar -xzf "$tmp/$asset" -C "$tmp" || return 1
  [ -f "$tmp/heijunka" ] || return 1
  mkdir -p "$BIN_DIR" || return 1
  chmod 755 "$tmp/heijunka" || return 1
  mv -f "$tmp/heijunka" "$BIN_DIR/heijunka" || return 1
  installed="$BIN_DIR/heijunka"
}

install_package() {
  if has bun; then
    say "installing with: bun add -g heijunka"
    bun add -g heijunka || return 1
    installed="$(bun pm bin -g 2>/dev/null || printf '%s' "${BUN_INSTALL:-$HOME/.bun}/bin")/heijunka"
  elif has npm; then
    say "installing with: npm i -g heijunka"
    npm i -g heijunka || return 1
    installed="$(npm prefix -g)/bin/heijunka"
  else
    return 1
  fi
}

if install_release; then
  :
elif install_package; then
  :
else
  fail "no release binary for $os-${arch:-$(uname -m)}, and neither bun nor npm is installed. Install Bun (https://bun.sh) and run this again."
fi

[ -x "$installed" ] || installed=$(command -v heijunka 2>/dev/null) || fail "installed, but no heijunka command was found."
version=$("$installed" version 2>/dev/null) || fail "$installed is in place, but \`heijunka version\` failed."
say "installed heijunka $version at $installed"

dir=$(dirname "$installed")
case ":$PATH:" in
  *":$dir:"*) ;;
  *)
    say "$dir is not on your PATH. Add it, then open a new shell:"
    case "$(basename "${SHELL:-sh}")" in
      zsh) printf "  echo 'export PATH=\"%s:\$PATH\"' >> ~/.zshrc\n" "$dir" ;;
      bash) printf "  echo 'export PATH=\"%s:\$PATH\"' >> ~/.bashrc\n" "$dir" ;;
      fish) printf "  fish_add_path %s\n" "$dir" ;;
      *) printf "  echo 'export PATH=\"%s:\$PATH\"' >> ~/.profile\n" "$dir" ;;
    esac
    ;;
esac

say "next: heijunka init"
