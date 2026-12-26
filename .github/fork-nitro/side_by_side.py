"""Screenshots the same screens in upstream's Nitro and the fork's Nitro on one emulator.

Both APKs use the package id com.t3tools.nitrotrial with different signing keys, so each one
installs on a clean slate, pairs with its own code and is uninstalled again. The tour never
sends, discards or changes thread data, so both apps see the same threads. Last, it cuts the
emulator's network and revokes its own login to show the reconnecting and refused states.
stitch.py then puts each pair side by side.

Usage: side_by_side.py <upstream.apk> <fork.apk> <out-dir> <server-base-dir> <port>
"""

import json
import os
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

PACKAGE = "com.t3tools.nitrotrial"
ACTIVITY = f"{PACKAGE}/{PACKAGE}.MainActivity"
THREAD_TITLE = "Make remote coding feel local"
THREAD_BODY = r"612 tests passed|remote-first command center|Moonbase"
# seed.ts and seed-nitro-fork-features.ts.
HOME_THREAD = "home:fixture"
HOME_AGENT = "Tune the handoff haptics"
QUEUED_THREAD = "fixture-queued"
LIMITED_THREAD = "fixture-limited"
DRAFT = "Side by side draft"

upstream_apk, fork_apk, out, server_base, port = sys.argv[1:6]
problems = []


def adb(*args, check=True):
    proc = subprocess.run(["adb", *args], capture_output=True, text=True, timeout=300)
    if check and proc.returncode != 0:
        raise RuntimeError(f"adb {' '.join(args)} failed: {proc.stderr or proc.stdout}")
    return proc.stdout


def dump():
    raw = subprocess.run(["adb", "exec-out", "uiautomator", "dump", "/dev/tty"],
                         capture_output=True, text=True, timeout=60).stdout
    xml = raw[raw.find("<?xml"): raw.rfind(">") + 1] if "<?xml" in raw else "<hierarchy/>"
    try:
        return ET.fromstring(xml)
    except ET.ParseError:
        return ET.fromstring("<hierarchy/>")


def find(pattern, root=None, exact=False):
    root = root if root is not None else dump()
    for node in root.iter("node"):
        for value in (node.get("text", ""), node.get("content-desc", "")):
            if value and ((exact and value.strip() == pattern) or (not exact and re.search(pattern, value, re.I))):
                return node
    return None


def wait_for(pattern, seconds=30, exact=False):
    deadline = time.time() + seconds
    while time.time() < deadline:
        node = find(pattern, exact=exact)
        if node is not None:
            return node
        time.sleep(2)
    return None


def tap(node):
    left, top, right, bottom = map(int, re.findall(r"\d+", node.get("bounds")))
    adb("shell", "input", "tap", str((left + right) // 2), str((top + bottom) // 2))


def editors():
    return [n for n in dump().iter("node") if "EditText" in n.get("class", "")]


def clear_system_dialogs():
    adb("shell", "settings", "put", "global", "hide_error_dialogs", "1")
    for _ in range(5):
        root = dump()
        if find(r"isn't responding$", root) is None:
            return
        wait = find("Wait", root, exact=True)
        if wait is not None:
            tap(wait)
        time.sleep(3)


def open_link(path):
    adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", f"t3nitro://{path}", PACKAGE)


def environment_id():
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/.well-known/t3/environment", timeout=20) as reply:
        return json.load(reply)["environmentId"]


def pairing_code():
    minted = subprocess.run(["bash", ".github/fork-nitro/server.sh", "pair", server_base, port],
                            capture_output=True, text=True, timeout=120, check=True).stdout
    return minted.strip().splitlines()[-1].split("#token=", 1)[1]


def auth(*args):
    return subprocess.run(["node", "apps/server/src/bin.ts", "auth", *args, "--base-dir", server_base],
                          capture_output=True, text=True, timeout=120, check=True,
                          env={**os.environ, "NO_COLOR": "1"}).stdout


def sessions():
    listed = auth("session", "list", "--json")
    return {entry["sessionId"] for entry in json.loads(listed[listed.index("["): listed.rindex("]") + 1])}


def scroll_down():
    # Slow enough not to fling, so both apps stop at the same offset.
    adb("shell", "input", "swipe", "540", "1700", "540", "700", "2500")


def back(times=1):
    for _ in range(times):
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        time.sleep(1)


def to_thread_list():
    for _ in range(5):
        if find(re.escape(THREAD_TITLE)) is not None:
            return
        back()
        time.sleep(1)
    adb("shell", "am", "force-stop", PACKAGE)
    adb("shell", "am", "start", "-W", "-n", ACTIVITY)
    wait_for(re.escape(THREAD_TITLE), 30)


def tour(side, apk):
    folder = os.path.join(out, side)
    os.makedirs(folder, exist_ok=True)
    seen = {}

    def shot(name, ok=True, settle=3):
        time.sleep(settle)
        with open(os.path.join(folder, f"{name}.png"), "wb") as handle:
            handle.write(subprocess.run(["adb", "exec-out", "screencap", "-p"],
                                        capture_output=True, timeout=60).stdout)
        seen[name] = bool(ok)
        if not ok:
            problems.append(f"{side}: {name} did not reach its screen")
        print(f"{side} {name}: {'ok' if ok else 'NOT REACHED'}", flush=True)

    adb("uninstall", PACKAGE, check=False)
    before = sessions()
    adb("install", apk)
    adb("shell", "am", "start", "-W", "-n", ACTIVITY)
    clear_system_dialogs()

    # Pair the way a first-time user does, as emulator_test.py's step 2.
    local = wait_for(r"^Connect locally instead$", 40)
    if local is not None:
        tap(local)
    fields = []
    deadline = time.time() + 30
    while time.time() < deadline and len(fields) < 2:
        fields = editors()
        time.sleep(1)
    for field, value in zip(fields, (f"10.0.2.2:{port}", pairing_code())):
        tap(field)
        time.sleep(1)
        adb("shell", "input", "text", value)
        time.sleep(1)
    listed = None
    for _ in range(4):
        add = find("Add environment", exact=True)
        if add is None:
            break
        tap(add)
        listed = wait_for(re.escape(THREAD_TITLE), 20)
        if listed is not None:
            break
    to_thread_list()
    listed = wait_for(re.escape(THREAD_TITLE), 30)
    if listed is None:
        shot("00-pairing-failed", False)
        problems.append(f"{side}: pairing-failed")
        return seen
    environment = urllib.parse.quote(environment_id(), safe="")

    shot("01-thread-list")

    tap(find(re.escape(THREAD_TITLE)))
    shot("02-thread", wait_for(THREAD_BODY, 45) is not None)

    menu = find(r"^More options$|^More$|^Thread actions$")
    if menu is not None:
        tap(menu)
    shot("03-thread-menu", menu is not None, settle=2)
    if menu is not None:
        back()

    model = find("Multi turn", exact=True)
    if model is not None:
        tap(model)
    shot("03b-model-picker", model is not None)
    if model is not None:
        back()

    field = next(iter(editors()), None)
    if field is not None:
        tap(field)
        time.sleep(1)
        adb("shell", "input", "text", DRAFT.replace(" ", "%s"))
    shot("04-composer", field is not None and find(DRAFT) is not None)
    back()

    open_link("settings")
    shot("05-settings", wait_for(r"^Connections$", 20) is not None)
    scroll_down()
    shot("05b-settings-scrolled", settle=2)

    open_link("settings/about")
    shot("06-about", wait_for(r"Version|Licenses", 20) is not None)

    open_link(f"settings/environments/{environment}")
    shot("07-environment", wait_for(r"Fixture|Pairing|Paired", 20) is not None)
    scroll_down()
    shot("07b-environment-scrolled", settle=2)

    open_link(f"threads/{environment}/{urllib.parse.quote(HOME_THREAD, safe='')}")
    shot("08-home-thread", wait_for(r"Two threads finished", 30) is not None)

    menu = find(r"^More options$|^More$")
    if menu is not None:
        tap(menu)
    shot("08b-home-menu", menu is not None, settle=2)
    if menu is not None:
        back()
    # Upstream has no folded rows, so there both shots repeat the thread as it is.
    for name, label in (("08c-home-agent-expanded", re.escape(HOME_AGENT)), ("08d-home-watch-expanded", r"^Watch report$")):
        folded = find(label) if side == "fork" else None
        if folded is not None:
            tap(folded)
        shot(name, side == "upstream" or folded is not None)

    open_link(f"threads/{environment}/{QUEUED_THREAD}")
    shot("09-queued-agent-message", wait_for(r"The release notes still name", 30) is not None)

    open_link(f"threads/{environment}/{LIMITED_THREAD}")
    shot("10-limited-thread", wait_for(r"Retry the fixture nightly upload", 30) is not None)

    open_link("settings/environment-new")
    shot("11-add-environment", wait_for(r"Pairing code|Connect locally instead|Add environment", 20) is not None)

    to_thread_list()
    scroll_down()
    shot("12-thread-list-scrolled", settle=2)

    # The fork waits two seconds before it calls a dropped connection Reconnecting.
    try:
        adb("shell", "cmd", "connectivity", "airplane-mode", "enable")
        shot("13-offline-after-1s", settle=1)
        shot("13b-offline-after-15s", settle=14)
    finally:
        adb("shell", "cmd", "connectivity", "airplane-mode", "disable")
    time.sleep(15)

    # A login the server no longer accepts: the fork offers Pair again.
    own = sessions() - before
    for session in own:
        auth("session", "revoke", session)
    adb("shell", "am", "force-stop", PACKAGE)
    adb("shell", "am", "start", "-W", "-n", ACTIVITY)
    time.sleep(10)
    open_link(f"settings/environments/{environment}")
    again = wait_for(r"^Pair again$", 40 if side == "fork" else 10)
    shot("14-login-refused", bool(own) and (side == "upstream" or again is not None))
    if again is not None:
        tap(again)
        shot("14b-pair-again", wait_for(r"Pairing code", 20) is not None)

    adb("uninstall", PACKAGE, check=False)
    return seen


os.makedirs(out, exist_ok=True)
summary = {}
for side, apk in (("upstream", upstream_apk), ("fork", fork_apk)):
    try:
        summary[side] = tour(side, apk)
    except Exception as error:  # noqa: BLE001 - the other side and the summary still run.
        problems.append(f"{side}: tour stopped: {error!r}")
        adb("uninstall", PACKAGE, check=False)
with open(os.path.join(out, "summary.json"), "w") as handle:
    json.dump({"screens": summary, "problems": problems}, handle, indent=2)
print("problems:", problems or "none")
# A screen one side cannot reach is a finding for the person comparing them; only a side
# that never paired makes the comparison useless.
sys.exit(1 if any("pairing-failed" in p or "tour stopped" in p for p in problems) else 0)
