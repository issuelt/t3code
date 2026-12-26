"""Drives the Nitro APK on an Android emulator through the seven usability checks.

Uses only adb, uiautomator dumps and screencap. Every step saves a screenshot, the view
hierarchy and a line in results.json; a person still has to look at the screenshots.

Usage: emulator_test.py <nitro.apk> <fork.apk|-> <out-dir> <pairing-url>
"""

import json
import os
import re
import subprocess
import sys
import time
import urllib.parse
import xml.etree.ElementTree as ET

NITRO = "com.t3tools.nitrotrial"
FORK = "com.t3tools.t3code.preview"
THREAD_TITLE = "Make remote coding feel local"
THREAD_BODY = re.compile(r"612 tests passed|remote-first command center|Moonbase", re.I)
PROMPT = "Respond with exactly: first fixture turn complete"
REPLY = "first fixture turn complete"

nitro_apk, fork_apk, out, pairing_url = sys.argv[1:5]
os.makedirs(out, exist_ok=True)
results = []


def adb(*args, check=True, capture=True):
    proc = subprocess.run(["adb", *args], capture_output=capture, text=True, timeout=180)
    if check and proc.returncode != 0:
        raise RuntimeError(f"adb {' '.join(args)} failed: {proc.stderr or proc.stdout}")
    return proc.stdout if capture else ""


def shot(name):
    with open(os.path.join(out, f"{name}.png"), "wb") as handle:
        handle.write(subprocess.run(["adb", "exec-out", "screencap", "-p"], capture_output=True, timeout=60).stdout)


def dump(name=None):
    raw = subprocess.run(
        ["adb", "exec-out", "uiautomator", "dump", "/dev/tty"],
        capture_output=True, text=True, timeout=60,
    ).stdout
    xml = raw[raw.find("<?xml"): raw.rfind(">") + 1] if "<?xml" in raw else "<hierarchy/>"
    if name:
        with open(os.path.join(out, f"{name}.xml"), "w") as handle:
            handle.write(xml)
    try:
        return ET.fromstring(xml)
    except ET.ParseError:
        return ET.fromstring("<hierarchy/>")


def labels(node):
    return f"{node.get('text', '')} {node.get('content-desc', '')}".strip()


def find(pattern, root=None, exact=False):
    root = root if root is not None else dump()
    for node in root.iter("node"):
        for value in (node.get("text", ""), node.get("content-desc", "")):
            if not value:
                continue
            if (exact and value.strip() == pattern) or (not exact and re.search(pattern, value, re.I)):
                return node
    return None


def wait_for(pattern, seconds=60, exact=False):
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


def alive(package):
    return adb("shell", "pidof", package, check=False).strip() != ""


def record(step, name, passed, detail):
    shot(name)
    dump(name)
    results.append({"step": step, "name": name, "passed": passed, "detail": detail})
    print(f"step {step} {'PASS' if passed else 'FAIL'}: {detail}", flush=True)
    with open(os.path.join(out, "results.json"), "w") as handle:
        json.dump(results, handle, indent=2)


def launch():
    adb("shell", "am", "start", "-W", "-n", f"{NITRO}/.MainActivity")


def all_texts():
    return [labels(node) for node in dump().iter("node") if labels(node)]


def clear_system_dialogs():
    """Dismisses "Pixel Launcher isn't responding", which a slow emulator shows over the app."""
    # Android then stops a frozen app instead of asking, so a frozen T3 app still fails alive().
    adb("shell", "settings", "put", "global", "hide_error_dialogs", "1")
    for _ in range(5):
        root = dump()
        if find(r"isn't responding$", root) is None:
            return
        tap(find("Wait", root, exact=True))
        time.sleep(3)


# 1. Installs and starts.
clear_system_dialogs()
adb("install", "-r", nitro_apk)
launch()
clear_system_dialogs()
time.sleep(10)
record(1, "01-launch", alive(NITRO), f"process alive={alive(NITRO)}; texts={all_texts()[:15]}")

# 2. Pairs the way a first-time user does: Connect locally instead, type the address and code,
# tap the checkmark. pairing_url is http://<host>:<port>/#token=<code>.
host = pairing_url.split("#", 1)[0].rstrip("/").removeprefix("http://")
code = pairing_url.split("#token=", 1)[1]
local = wait_for(r"^Connect locally instead$", 30)
if local is not None:
    tap(local)
fields = []
deadline = time.time() + 30
while time.time() < deadline and len(fields) < 2:
    fields = [n for n in dump().iter("node") if "EditText" in n.get("class", "")]
    time.sleep(1)
for field, value in zip(fields, (host, code)):
    tap(field)
    time.sleep(1)
    adb("shell", "input", "text", value)
    time.sleep(1)
shot("02a-form")
dump("02a-form")
add = None
paired = None
for _ in range(4):
    add = find("Add environment", exact=True)
    if add is None:
        break
    tap(add)
    paired = wait_for(THREAD_TITLE, 20)
    if paired is not None:
        break
time.sleep(3)
record(2, "02-paired", paired is not None,
       f"fields={len(fields)}; thread list after pairing={'shown' if paired is not None else 'missing'}; texts={all_texts()[:20]}")

# 3. The thread list shows the seeded thread. Back out of Settings if pairing left us there.
title = None
for _ in range(4):
    title = wait_for(THREAD_TITLE, 20)
    if title is not None:
        break
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
record(3, "03-threads", title is not None, f"thread row={'found' if title is not None else 'missing'}")

# 4. The thread opens with its messages.
body = None
if title is not None:
    tap(title)
    body = wait_for(THREAD_BODY.pattern, 45)
    time.sleep(3)
record(4, "04-thread", body is not None, f"message text={'found' if body is not None else 'missing'}")

# 5. A message sends and the Replay reply appears.
def phrase_count():
    return sum(labels(n).count(REPLY) for n in dump().iter("node"))


reply = None
before = phrase_count()
editor = next((n for n in dump().iter("node") if "EditText" in n.get("class", "")), None)
if editor is not None:
    tap(editor)
    time.sleep(1)
    adb("shell", "input", "text", PROMPT.replace(" ", "%s"))
    time.sleep(1)
    shot("05a-typed")
    dump("05a-typed")
    # The send button has no accessibility label: it is the rightmost clickable view in the composer.
    root = dump()
    typed = next((n for n in root.iter("node") if "EditText" in n.get("class", "")), editor)
    top = int(re.findall(r"\d+", typed.get("bounds"))[1])
    row = [n for n in root.iter("node") if n.get("clickable") == "true"
           and int(re.findall(r"\d+", n.get("bounds"))[1]) >= top - 40]
    send = max(row, key=lambda n: tuple(int(v) for v in re.findall(r"\d+", n.get("bounds"))[2:4]), default=None)
    if send is not None:
        tap(send)
    # The prompt and the recorded reply both contain the phrase. Only the visible part of the
    # thread is in the dump, so require growth and two copies rather than an exact delta.
    deadline = time.time() + 90
    while time.time() < deadline:
        count = phrase_count()
        if count > before and count >= 2:
            reply = True
            break
        time.sleep(2)
    time.sleep(3)
record(5, "05-reply", reply is not None,
       f"editor={'found' if editor is not None else 'missing'}; reply phrase count {before} -> {phrase_count()}")

# 6. Still paired after a force-stop.
adb("shell", "am", "force-stop", NITRO)
time.sleep(2)
launch()
again = wait_for(THREAD_TITLE, 60)
pair_form = next((n for n in (find("Add environment", exact=True), find("Pairing code", exact=True)) if n is not None), None)
record(6, "06-relaunch", again is not None and pair_form is None,
       f"thread row after relaunch={'found' if again is not None else 'missing'}; pairing form={'shown' if pair_form is not None else 'absent'}")

# Fork features on Nitro, against seed.ts's made-up Home thread. Each check screenshots its screen.
HOME_AGENT = "Tune the handoff haptics"
HOME_LINKED = "Lab bench nightly"


def back_to_threads():
    for _ in range(4):
        if find(r"^Home$", exact=False) is not None and find(THREAD_TITLE) is not None:
            return
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        time.sleep(2)


def fork_feature_checks():
    back_to_threads()
    # Home row above the list; the Home thread itself is not also a list row.
    root = dump()
    homes = [n for n in root.iter("node")
             if "Home" in (n.get("text", "").strip(), n.get("content-desc", "").strip())]
    record("home-row", "f1-home-row", len(homes) >= 1 and find(THREAD_TITLE, root) is not None,
           f"Home rows={len(homes)}; texts={all_texts()[:20]}")

    # The Home thread: folded agent rows with their senders, a folded watch report, no silent row.
    opened = None
    if homes:
        tap(homes[0])
        opened = wait_for(HOME_AGENT, 45, exact=True)
        time.sleep(3)
    root = dump()
    folded = find(r"Completed · " + HOME_AGENT, root)
    silent = find(r"<!--|quiet", root)
    record("home-thread", "f2-home-thread",
           opened is not None and find(HOME_LINKED, root) is not None and folded is not None and silent is None,
           f"agent sender={'shown' if opened is not None else 'missing'}; linked sender={'shown' if find(HOME_LINKED, root) is not None else 'missing'}; "
           f"watch line={'shown' if folded is not None else 'missing'}; silent answer={'shown' if silent is not None else 'hidden'}; texts={all_texts()[:25]}")

    # Expanding the agent row shows its message and Open thread.
    agent = find(HOME_AGENT, exact=True)
    expanded = None
    if agent is not None:
        tap(agent)
        expanded = wait_for(r"^Open thread$", 15)
        time.sleep(2)
    record("agent-expanded", "f3-agent-expanded", expanded is not None,
           f"Open thread={'shown' if expanded is not None else 'missing'}; texts={all_texts()[:25]}")

    # Expanding the watch report names its event count.
    report = find(r"Completed · " + HOME_AGENT)
    heading = None
    if report is not None:
        tap(report)
        heading = wait_for(r"Watch report · 2 events", 15)
        time.sleep(2)
    record("watch-expanded", "f4-watch-expanded", heading is not None,
           f"heading={'shown' if heading is not None else 'missing'}; texts={all_texts()[:25]}")

    # Home's header: Start fresh in its menu and no Git button.
    git_button = find("Git", exact=True)
    overflow = find(r"^More options$|^More$")
    start_fresh = None
    if overflow is not None:
        tap(overflow)
        start_fresh = wait_for(r"^Start fresh$", 10)
        time.sleep(1)
    # As apps/mobile's Home header: Start fresh and the activity menu, but no thread moves.
    side_chats = find(r"^Side chats$")
    thread_actions = find(r"^Move to project|^Continue on another machine$")
    record("home-menu", "f5-home-menu",
           start_fresh is not None and side_chats is not None and git_button is None and thread_actions is None,
           f"Start fresh={'shown' if start_fresh is not None else 'missing'}; Side chats={'shown' if side_chats is not None else 'missing'}; "
           f"Git button={'shown' if git_button is not None else 'absent'}; "
           f"thread actions={'shown' if thread_actions is not None else 'absent'}; texts={all_texts()[:25]}")
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    time.sleep(1)
    back_to_threads()


try:
    fork_feature_checks()
except Exception as error:  # A broken check must not hide the steps after it.
    results.append({"step": "fork-features", "passed": False, "detail": repr(error)})


# 7. The normal fork app installs beside it and both start.
if fork_apk != "-":
    adb("install", "-r", fork_apk)
    adb("shell", "monkey", "-p", FORK, "-c", "android.intent.category.LAUNCHER", "1")
    time.sleep(12)
    shot("07a-fork-app")
    packages = adb("shell", "pm", "list", "packages", "com.t3tools")
    fork_alive = alive(FORK)
    launch()
    time.sleep(5)
    both = NITRO in packages and FORK in packages
    record(7, "07-side-by-side", both and fork_alive and alive(NITRO),
           f"packages={packages.split()}; fork alive={fork_alive}; nitro alive={alive(NITRO)}")
else:
    results.append({"step": 7, "passed": False, "detail": "no fork APK"})

with open(os.path.join(out, "results.json"), "w") as handle:
    json.dump(results, handle, indent=2)
failed = [r["step"] for r in results if not r["passed"]]
print("FAILED steps:", failed if failed else "none")
sys.exit(1 if failed else 0)
