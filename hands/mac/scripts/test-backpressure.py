"""A client that stops reading must not trap the helper behind a full stdout pipe."""
import json
from pathlib import Path
import subprocess
import sys
import threading

binary = Path(sys.argv[1]).resolve()
# A large ping id fills stdout without touching a window or using permissions.
def ping(n):
    return (json.dumps({"jsonrpc": "2.0", "method": "ping", "id": str(n) + "a" * 32768}) + "\n").encode()

def flood(child):
    try:
        for n in range(512):
            child.stdin.write(ping(n))
        child.stdin.flush()
    except BrokenPipeError:
        pass

with subprocess.Popen([binary, "mcp"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0) as child:
    writer = threading.Thread(target=flood, args=(child,), daemon=True)
    writer.start()
    try:
        assert child.wait(timeout=8) == 1, "expected overloaded transport to revoke work and close"
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
        writer.join(timeout=1)

normal = subprocess.run([binary, "mcp"], input=ping(1), capture_output=True, check=True, timeout=8)
assert json.loads(normal.stdout)["id"] == json.loads(ping(1))["id"]
