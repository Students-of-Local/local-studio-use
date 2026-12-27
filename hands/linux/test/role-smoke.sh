#!/bin/sh
# GTK 4 uses different display names for some AT-SPI roles than the cache does.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
: "${LOCAL_STUDIO_COMPUTER_LIVE_BIN:?Set the absolute path to the Linux helper}"
if [ -z "${HANDS_SESSION_INNER:-}" ]; then
  export TMPDIR=/var/tmp # Leave room for the private Wayland socket path.
  export LSU_TEST_NODE="$(command -v node)"
  exec "$here/headless-session.sh" sway -- sh "$here/role-smoke.sh"
fi
case "$XDG_RUNTIME_DIR" in */hands-session.??????) ;; *) exit 2 ;; esac
case "$SWAYSOCK" in "$XDG_RUNTIME_DIR"/sway-ipc.*.sock) ;; *) exit 2 ;; esac
test -S "$SWAYSOCK" && test -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" || exit 2
test -x /usr/bin/zenity
cd "$here/../../.."
root=$(mktemp -d "$XDG_RUNTIME_DIR/form.XXXXXX")
export XDG_DATA_HOME="$root/data" XDG_STATE_HOME="$root/state" LOCAL_STUDIO_BROWSER_DIR="$root/config"
export LOCAL_STUDIO_BROWSER_CACHE_DIR="$root/cache"
mkdir -p "$XDG_DATA_HOME/applications" "$LOCAL_STUDIO_BROWSER_DIR"
cat >"$XDG_DATA_HOME/applications/lsu-form.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=LSU form
Exec=/usr/bin/zenity --forms --title=LocalFormCheck --text=Practice --add-entry=Title --add-entry=Summary
Categories=Utility;
DESKTOP
printf '%s\n' '{"access":"default","apps":["lsu-form.desktop"]}' >"$LOCAL_STUDIO_BROWSER_DIR/hands.json"
timeout 35 "$LSU_TEST_NODE" --input-type=module <<'JS'
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { HandsSession } from "./cli/test/helpers/hands-conformance.mjs";

function focused(n) {
  if (n.focused) return n;
  for (const child of [...n.nodes, ...n.floating_nodes]) {
    const current = focused(child);
    if (current) return current;
  }
}
const focus = () => focused(JSON.parse(execFileSync("swaymsg", ["-rt", "get_tree"])));
const person = focus();
assert.equal(person.name, "Person Window");
const monitor = spawn("swaymsg", ["-mr", "-t", "subscribe", '["window","tick"]']);
const events = createInterface({input: monitor.stdout})[Symbol.asyncIterator]();
async function untilTick(first) {
  for (;;) {
    const {done, value} = await events.next();
    assert.ok(!done, "Lost Sway focus monitor");
    const event = JSON.parse(value);
    if (event.change === "focus") assert.equal(event.container.id, person.id);
    if (event.first === first && (first || event.payload === "finished")) return;
  }
}
const s = new HandsSession(process.env.LOCAL_STUDIO_COMPUTER_LIVE_BIN, ["mcp"]);
async function ok(name, args) {
  const {envelope} = await s.call(name, args);
  assert.ok(envelope?.ok, JSON.stringify(envelope));
  return envelope.data;
}
try {
  await untilTick(true);
  await s.initialize();
  const {window, scope, title} = await ok("open", {app:"lsu-form.desktop"});
  try {
    assert.equal(scope, "agent_workspace");
    assert.equal(title, "LocalFormCheck");
    const fields = [["Title", "Inventory 24"], ["Summary", "Review 7 rows"]];
    const role = "textfield";
    for (const [name] of fields) {
      const {matches} = await ok("find", {window, name});
      assert.deepEqual(matches.map(m => m.role).sort(), ["statictext", role]);
    }
    const steps = fields.map(([label, value]) => ({tool:"set_value", args:{window, label, role, value}}));
    const batch = await ok("run_steps", {steps, wait:0});
    assert.equal(batch.complete, true, JSON.stringify(batch));
    assert.equal(batch.done, fields.length);
    for (const [text, value] of fields) {
      const {matches} = await ok("find", {window, role, text});
      assert.equal(matches.length, 1);
      const result = await ok("get", {ref:matches[0].ref, property:"text"});
      assert.equal(result.value, value);
    }
  } finally {
    await ok("close", {window});
  }
  execFileSync("swaymsg", ["-t", "send_tick", "finished"]);
  await untilTick(false);
  assert.equal(focus().id, person.id);
  console.log("Both GTK fields verified. Focus stayed on Person Window.");
} finally {
  monitor.kill();
  await s.close();
}
JS
