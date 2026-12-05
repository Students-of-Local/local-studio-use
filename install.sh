#!/bin/sh
# One-command installer for Local Studio Use (macOS and Linux).
#
#   curl -fsSL https://raw.githubusercontent.com/Students-of-Local/local-studio-use/main/install.sh | sh
#
# Installs local-studio-browser, local-studio-computer (when bundled or built), the unpacked
# Chromium extension, native messaging hosts, and configures detected coding agents.
#
# Options:
#   --release <dir>     Install from an already-downloaded release folder
#   --version <tag>     Install a specific GitHub release tag (e.g. browser-v1.4.1)
#   --source            Build and install from source instead of downloading a release
#   --dir <path>        Checkout folder for --source (default ~/.local/share/local-studio-use/src)
#   --no-agents         Skip wiring coding agents (Claude Code, Codex, Gemini CLI, Cursor, ...)
#   --skip-attestation  Skip `gh attestation verify` (SHA256SUMS is still checked)
#   -h, --help          Show this help

set -eu

REPO="${LOCAL_STUDIO_REPO:-Students-of-Local/local-studio-use}"
API_BASE="${LOCAL_STUDIO_API_BASE:-https://api.github.com}"
RELEASE_DIR=""
VERSION_TAG=""
FORCE_SOURCE=0
WIRE_AGENTS=1
SKIP_ATTESTATION=0
SRC_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/local-studio-use/src"

usage() {
	sed -n '2,16p' "$0" 2>/dev/null || cat <<'EOF'
One-command installer for Local Studio Use (macOS and Linux).
  curl -fsSL https://raw.githubusercontent.com/Students-of-Local/local-studio-use/main/install.sh | sh
Options: --release <dir> | --version <tag> | --source | --dir <path> | --no-agents | --skip-attestation
EOF
}

while [ $# -gt 0 ]; do
	case "$1" in
		--release)
			[ $# -ge 2 ] || { echo "error: --release requires a folder" >&2; exit 2; }
			RELEASE_DIR="$2"
			shift 2
			;;
		--version)
			[ $# -ge 2 ] || { echo "error: --version requires a tag" >&2; exit 2; }
			VERSION_TAG="$2"
			shift 2
			;;
		--source)
			FORCE_SOURCE=1
			shift
			;;
		--dir)
			[ $# -ge 2 ] || { echo "error: --dir requires a path" >&2; exit 2; }
			SRC_DIR="$2"
			shift 2
			;;
		--no-agents)
			WIRE_AGENTS=0
			shift
			;;
		--skip-attestation)
			SKIP_ATTESTATION=1
			shift
			;;
		-h|--help)
			usage
			exit 0
			;;
		*)
			echo "error: unknown option: $1" >&2
			exit 2
			;;
	esac
done

say() {
	printf '%s\n' "$*"
}

die() {
	printf 'error: %s\n' "$*" >&2
	exit 1
}

need_cmd() {
	command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"
}

detect_platform() {
	os="$(uname -s)"
	arch="$(uname -m)"
	case "$os" in
		Darwin) os="darwin" ;;
		Linux) os="linux" ;;
		*) die "unsupported OS: $os (on Windows, use install.ps1)" ;;
	esac
	case "$arch" in
		arm64|aarch64) arch="arm64" ;;
		x86_64|amd64) arch="x64" ;;
		*) die "unsupported architecture: $arch" ;;
	esac
	PLATFORM_TAG="${os}-${arch}"
}

sha256_file() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | awk '{print tolower($1)}'
	elif command -v shasum >/dev/null 2>&1; then
		shasum -a 256 "$1" | awk '{print tolower($1)}'
	elif command -v openssl >/dev/null 2>&1; then
		openssl dgst -sha256 "$1" | awk '{print tolower($NF)}'
	else
		die "need sha256sum, shasum, or openssl to verify downloads"
	fi
}

verify_sum() {
	dir="$1"
	file="$2"
	sums="${dir}/SHA256SUMS"
	[ -f "$sums" ] || die "missing SHA256SUMS in $dir"
	want="$(awk -v f="$file" '
		{
			h = tolower($1)
			name = $0
			sub(/^[0-9a-fA-F]{64}[ \t]+\*?/, "", name)
			sub(/\r$/, "", name)
			if (name == f) { print h; exit }
		}
	' "$sums")"
	[ -n "$want" ] || die "$file is not listed in SHA256SUMS"
	got="$(sha256_file "${dir}/${file}")"
	[ "$got" = "$want" ] || die "SHA-256 mismatch for $file (got $got, want $want)"
}

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/local-studio-install.XXXXXX")"
cleanup() {
	rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

install_from_release_dir() {
	dir="$1"
	archive=""
	for f in "$dir"/local-studio-browser-*-"${PLATFORM_TAG}".tar.gz; do
		if [ -f "$f" ]; then
			[ -z "$archive" ] || die "multiple ${PLATFORM_TAG} archives in $dir"
			archive="$(basename "$f")"
		fi
	done
	[ -n "$archive" ] || die "no local-studio-browser-*-${PLATFORM_TAG}.tar.gz found in $dir"

	verify_sum "$dir" "$archive"
	say "Verified ${archive} against SHA256SUMS."

	boot="${TMP_DIR}/boot"
	mkdir -p "$boot"
	tar -xzf "${dir}/${archive}" -C "$boot"
	top="$(tar -tzf "${dir}/${archive}" | head -n 1 | cut -d/ -f1)"
	bin="${boot}/${top}/local-studio-browser"
	[ -x "$bin" ] || die "archive did not contain executable ${top}/local-studio-browser"

	if [ "$SKIP_ATTESTATION" -eq 1 ]; then
		"$bin" install --release "$dir" --skip-attestation
	else
		"$bin" install --release "$dir"
	fi
}

try_github_release() {
	need_cmd curl
	if [ -n "$VERSION_TAG" ]; then
		url="${API_BASE}/repos/${REPO}/releases/tags/${VERSION_TAG}"
	else
		url="${API_BASE}/repos/${REPO}/releases?per_page=10"
	fi
	json="${TMP_DIR}/releases.json"
	if ! curl -fsSL -H "Accept: application/vnd.github+json" "$url" -o "$json" 2>/dev/null; then
		return 1
	fi

	# Extract download URLs for SHA256SUMS and this platform's tarball from the release JSON.
	urls="$(tr ',' '\n' < "$json" | sed -n 's/.*"browser_download_url"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
	archive_url="$(printf '%s\n' "$urls" | awk -v tag="$PLATFORM_TAG" '$0 ~ "/local-studio-browser-[0-9]+\\.[0-9]+\\.[0-9]+-" tag "\\.tar\\.gz$" { print; exit }')"
	[ -n "$archive_url" ] || return 1
	release_prefix="${archive_url%/*}"
	sums_url="${release_prefix}/SHA256SUMS"
	archive_name="${archive_url##*/}"

	dl="${TMP_DIR}/release"
	mkdir -p "$dl"
	say "Downloading ${archive_name} from ${REPO}..."
	curl -fsSL "$sums_url" -o "${dl}/SHA256SUMS" &
	p1=$!
	curl -fsSL "$archive_url" -o "${dl}/${archive_name}" &
	p2=$!
	wait "$p1" || return 1
	wait "$p2" || return 1

	install_from_release_dir "$dl"
	return 0
}

install_from_source() {
	need_cmd git
	need_cmd node

	if [ -f "./scripts/build.mjs" ] && [ -f "./scripts/package-release.mjs" ] && [ -f "./cli/package.json" ]; then
		repo_dir="$(pwd)"
		say "Building from current checkout (${repo_dir})..."
	else
		repo_dir="$SRC_DIR"
		if [ -d "${repo_dir}/.git" ]; then
			say "Updating source checkout in ${repo_dir}..."
			git -C "$repo_dir" pull --ff-only
		else
			say "Cloning ${REPO} into ${repo_dir}..."
			mkdir -p "$(dirname "$repo_dir")"
			git clone --depth 1 "https://github.com/${REPO}.git" "$repo_dir"
		fi
	fi

	if [ ! -d "${repo_dir}/vendor/pi-mono" ] || [ ! -d "${repo_dir}/node_modules" ]; then
		say "Installing extension dependencies..."
		(cd "$repo_dir" && ./scripts/setup-siblings.sh)
	fi
	if [ ! -d "${repo_dir}/cli/node_modules" ]; then
		(cd "${repo_dir}/cli" && npm ci --no-audit --no-fund)
	fi

	say "Building slim extension and CLI..."
	(cd "$repo_dir" && TMPDIR="${TMPDIR:-/tmp}" LOCAL_STUDIO_BROWSER_NO_BUMP=1 LOCAL_STUDIO_BROWSER_NO_SOURCEMAP=1 node scripts/build.mjs)
	(cd "${repo_dir}/cli" && TMPDIR="${TMPDIR:-/tmp}" npm run build)

	hands_arg=""
	if [ "$PLATFORM_TAG" = "linux-x64" ] && [ -f "${repo_dir}/hands/linux/Cargo.toml" ] && command -v cargo >/dev/null 2>&1; then
		say "Building native Linux computer-use helper (Rust)..."
		if cargo build --release --manifest-path "${repo_dir}/hands/linux/Cargo.toml"; then
			hands_bin="${repo_dir}/hands/linux/target/release/local-studio-computer"
			[ -x "$hands_bin" ] && hands_arg="${PLATFORM_TAG}=${hands_bin}"
		fi
	fi

	rel="${TMP_DIR}/built-release"
	mkdir -p "$rel"
	if [ -n "$hands_arg" ]; then
		(cd "$repo_dir" && TMPDIR="${TMPDIR:-/tmp}" node scripts/package-release.mjs --out "$rel" --targets "$PLATFORM_TAG" --hands "$hands_arg")
	else
		(cd "$repo_dir" && TMPDIR="${TMPDIR:-/tmp}" node scripts/package-release.mjs --out "$rel" --targets "$PLATFORM_TAG")
	fi

	SKIP_ATTESTATION=1
	install_from_release_dir "$rel"
}

detect_platform
say "Installing Local Studio Use (${PLATFORM_TAG})..."

if [ -n "$RELEASE_DIR" ]; then
	install_from_release_dir "$RELEASE_DIR"
elif [ "$FORCE_SOURCE" -eq 1 ]; then
	install_from_source
else
	if ! try_github_release; then
		say "No prebuilt ${PLATFORM_TAG} release found on ${REPO}; falling back to source build."
		install_from_source
	fi
fi

INSTALLED_BIN="${HOME}/.local/bin/local-studio-browser"
if [ ! -x "$INSTALLED_BIN" ]; then
	INSTALLED_BIN="${XDG_DATA_HOME:-$HOME/.local/share}/local-studio-browser/release/local-studio-browser"
fi

if [ "$WIRE_AGENTS" -eq 1 ] && [ -x "$INSTALLED_BIN" ]; then
	say ""
	say "Configuring detected coding agents..."
	if ! "$INSTALLED_BIN" setup --agents --yes; then
		say "Warning: some coding agents could not be configured automatically; run local-studio-browser setup --agents"
	fi
fi

EXT_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/local-studio-browser/extension"
if [ "$(uname -s)" = "Darwin" ]; then
	EXT_DIR="${HOME}/Library/Application Support/Local Studio Browser/extension"
fi

say ""
say "Installed Local Studio Use."
case ":${PATH}:" in
	*":${HOME}/.local/bin:"*) ;;
	*)
		say "Add to your shell PATH:"
		say "  export PATH=\"\$HOME/.local/bin:\$PATH\""
		;;
esac
say "Load the extension once in Chrome/Helium/Brave/Edge:"
say "  1. Open chrome://extensions and turn on Developer mode."
say "  2. Click Load unpacked and pick: ${EXT_DIR}"
say "Check everything anytime with: local-studio-browser doctor"
