#!/bin/sh
set -eu
test -n "$HANDS_SESSION_INNER"
test -n "$SWAYSOCK"
# Run only under the private Sway test session created by hands/linux/test/headless-session.sh.
: "${LOCAL_STUDIO_COMPUTER_BIN:?Set LOCAL_STUDIO_COMPUTER_BIN to the Linux helper under test}"
root=$(mktemp -d /var/tmp/lsc-smoke.XXXXXXXX)
trap 'rm -rf "$root"' EXIT
export XDG_DATA_HOME="$root/data" XDG_STATE_HOME="$root/state" LOCAL_STUDIO_BROWSER_DIR="$root/config" LOCAL_STUDIO_BROWSER_CACHE_DIR="$root/cache"
export FIXTURE="$PWD/hands/linux/test/fixture.py"
mkdir -p "$LOCAL_STUDIO_BROWSER_DIR"
printf '{"access":"default","apps":["%s"]}\n' "$FIXTURE" >"$LOCAL_STUDIO_BROWSER_DIR/hands.json"
focused() { swaymsg -rt get_tree | python3 -c 'import json,sys
def walk(n):
 if n.get("focused"):print(n["name"])
 for child in n.get("nodes",[])+n.get("floating_nodes",[]):walk(child)
walk(json.load(sys.stdin))'; }
test "$(focused)" = "Person Window"
node lsc/dist/index.js repl --json --timeout 24000 <<'JS'
const launched = await openApp(process.env.FIXTURE);
const wid = launched.data.window;
const w = win(wid);
try {
 const page = await openTab();
 await page.eval("document.body.innerHTML='<main>Combined check</main>'");
 const phrase = await page.read();
 await w.waitFor({text:"Note",timeout_ms:3000});
 const checked = {requireComplete:true,wait:0};
 const save = {tool:"click",args:{text:"Save"}};
 const readStatus = async () => {
   const label = (await w.find("Status")).data.matches[0];
   return (await w.get(label.ref,{property:"text"})).data.value;
 };
 const saved = await w.steps([{tool:"set_value",args:{label:"Note",value:phrase}},save],checked);
 if (!saved.rows || saved.data.done!==2) throw Error("Missing native readback");
 const current = await readStatus();
 if(current!=="saved: Combined check") throw Error("Failed desktop readback: "+current);
 // A missing button must stop the batch before Save. The first edit already landed.
 let stoppedAt;
 try {
   await w.steps([{tool:"type",args:{label:"Note",text:"!"}},
     {tool:"click",args:{text:"Missing control"}},save],checked);
 } catch (err) { stoppedAt = err.result?.data; }
 if (stoppedAt?.complete!==false || stoppedAt.done!==1 || stoppedAt.steps[1]?.ok!==false ||
     (await readStatus())!==current) throw Error("Unexpected partial batch");
 const field = (await w.find("Note",{role:"textfield"})).data.matches[0];
 const edited = stoppedAt.steps[0].value;
 if (![phrase+"!","!"+phrase].includes(edited)) throw Error("Unexpected text after edit: "+edited);
 if ((await w.get(field.ref,{property:"text"})).data.value!==edited) throw Error("Check the edit before retrying");
 await w.steps([save],checked);
 const recovered = await readStatus();
 if(recovered!=="saved: "+edited) throw Error("Failed to recover without repeating the edit");
 const waiting=w.waitFor({text:"absent test label",timeout_ms:10000}).then(()=>false,e=>/cancelled/.test(e.message));
 await sleep(150);
 const start=Date.now();
 const stopped=await stop();
 if(!stopped.stopped || !(await waiting)) throw Error("Failed to stop the native waiter");
 const stopMs = Date.now() - start;
 if (stopMs > 1000) throw Error("Stop did not interrupt the wait");
 if (launched.data.scope !== "agent_workspace") throw Error("Unexpected window scope");
 return {current,recovered,stopMs,tabs:(await listTabs()).length,scope:launched.data.scope};
} finally { await close(wid); }
JS
test "$(focused)" = "Person Window"
echo "Focus stayed on Person Window"
