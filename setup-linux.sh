#!/bin/bash
# Build from a trusted checkout. Only --mcp registers clients.
set -euo pipefail
umask 077
fail() { printf '%s\n' "$*" >&2; exit 1; }
usage() {
    echo "Usage: ./setup-linux.sh [--mcp]"
    echo "Build and install the CLI and Linux helper for this user. No OS settings change."
    echo "--mcp registers detected clients. Local desktop access defaults to Full Access."
}
case "${1-}" in
    -h|--help) usage; exit 0 ;;
    ""|--mcp) ;;
    *) usage >&2; exit 2 ;;
esac
(( $# <= 1 )) || { usage >&2; exit 2; }
[[ $OSTYPE == linux* && ${HOME-} == /* && $HOME != / ]] || fail "Run in Linux with an absolute user HOME."
(( EUID != 0 )) || fail "Run as your desktop user, without sudo."
for tool in node npm cargo cc flock; do
    command -v "$tool" >/dev/null || fail "Missing $tool. Install Node.js 22+, npm, Rust with Cargo, a C compiler and util-linux."
done
node=$(node -p 'process.execPath')
"$node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || fail "Use Node.js 22 or later."
root=$(cd -- "$(dirname -- "$0")" && pwd -P)
cd "$root"
store=$HOME/.local/share/local-studio-use
bin=$HOME/.local/bin
dest=$bin/lsu
[[ ! -L $store && ! -L $bin ]] || fail "Check the linked installation directory before installing."
mkdir -p -- "$store" "$bin"
exec 9<"$store"
flock -n 9 || fail "Another setup is running."
previous=
if [[ -L $dest ]]; then
    IFS= read -r -d "" previous < <(readlink -z -- "$dest") || fail "Cannot read $dest."
    parent=${previous%/lsu}
    [[ ${parent%/*} == "$store" && ${parent##*/} =~ ^release\.[a-zA-Z0-9]{10}$ && $previous == "$parent/lsu" &&
        ! -L $parent && ! -L $previous && ! -L $parent/.lsu-release && -f $parent/.lsu-release && -f $previous && -x $previous ]] ||
        fail "Keeping existing $dest. Move it aside before installing."
elif [[ -e $dest ]]; then
    fail "Keeping existing $dest. Move it aside before installing."
fi

release=$(mktemp -d "$store/release.XXXXXXXXXX")
activated=false
switch=
cleanup() {
    if [[ -n $switch ]]; then rm -f -- "$switch/next"; rmdir -- "$switch"; fi
    if [[ $activated == false && $(readlink -- "$dest" || :) != "$release/lsu" ]]; then
        rm -rf -- "$release"
    fi
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM
echo "Building Local Studio Use and its Linux helper…"
work=$release/build
mkdir -p "$work/lsc" "$work/docs/brand"
cp -R lsc/{package.json,package-lock.json,scripts,src} "$work/lsc/"
cp docs/brand/mark.svg "$work/docs/brand/"
(
    cd "$work/lsc"
    npm ci --no-audit --no-fund --ignore-scripts
    # Preserve source revision metadata when building outside the checkout.
    if repo=$(git -C "$root" rev-parse --absolute-git-dir 2>/dev/null); then export GIT_DIR="$repo"; fi
    LSC_CLI_COMPILED=1 LSC_CLI_OUT_DIR="$work/out" npm run build
)
mv "$work/out/index.js" "$release/index.mjs"
cargo build --locked --release --manifest-path hands/linux/Cargo.toml --target-dir "$work/target"
install -m 700 "$work/target/release/local-studio-computer" "$release/local-studio-computer"
rm -rf -- "$work"
{
    echo '#!/bin/bash'
    echo 'if [[ ${1-} == setup ]]; then custom=false'
    echo '    for arg in "$@"; do [[ $arg != --command ]] || custom=true; done'
    printf '    if [[ ${custom-} != true ]]; then set -- "$@" --command %q; fi\n' "$dest"
    echo 'fi'
    printf 'exec %q %q "$@"\n' "$node" "$release/index.mjs"
} >"$release/lsu"
chmod 700 "$release/lsu"
"$release/local-studio-computer" --version | grep -q '^local-studio-computer ' || fail "Linux helper did not start."
"$release/lsu" --version | grep -Eq '^[0-9]+[.][0-9]+[.][0-9]+' || fail "CLI did not start."
touch "$release/.lsu-release"
if [[ -n $previous ]]; then
    # Rename within the launcher filesystem even when the data directory is mounted elsewhere.
    switch=$(mktemp -d "$bin/.lsu.XXXXXXXXXX")
    ln -s -- "$release/lsu" "$switch/next"
    IFS= read -r -d "" current < <(readlink -z -- "$dest") && [[ $current == "$previous" ]] || fail "Launcher changed during setup."
    mv -T -- "$switch/next" "$dest"
    printf 'To roll back, run ln -sfnT -- %q %q\n' "$previous" "$dest"
else
    ln -sT -- "$release/lsu" "$dest"
fi
activated=true
printf 'Installed %s\n' "$dest"
if [[ $(command -v lsu || :) != "$dest" ]]; then
    printf 'Use %q or add %q first on PATH.\n' "$dest" "$bin"
fi
status=0
if [[ ${1-} == --mcp ]]; then
    echo 'Registering MCP clients. Local desktop access defaults to Full Access.'
    "$dest" setup || status=$?
fi
if ! "$dest" doctor; then
    printf 'Installed. Desktop checks need attention. In the desktop session, run %q doctor again.\n' "$dest" >&2
    exit 1
fi
exit "$status"
