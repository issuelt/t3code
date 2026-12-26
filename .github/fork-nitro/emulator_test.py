"""Drives the Nitro APK on an Android emulator through the seven usability checks and the fork feature checks.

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
import urllib.request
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

# Fork features ported to Nitro, against seed-nitro-fork-features.ts. Each check saves its screen.
QUEUED_TITLE = "Polish the fixture release notes"
QUEUED_TEXT = "The release notes still name"
LIMITED_TITLE = "Retry the fixture nightly upload"
LINKED_LABEL = "Fixture lab bench"


def to_thread_list():
    for _ in range(5):
        if find(THREAD_TITLE) is not None:
            return
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        time.sleep(2)
    launch()
    wait_for(THREAD_TITLE, 30)


def environment_id():
    port = urllib.parse.urlsplit(pairing_url.split("#", 1)[0]).port
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/.well-known/t3/environment", timeout=20) as reply:
        return json.load(reply)["environmentId"]


def nitro_fork_feature_checks():
    to_thread_list()
    # A thread whose provider hit its usage limit reads Limited in the list.
    row = wait_for(re.escape(LIMITED_TITLE), 30)
    limited = find(r"^Limited")
    record("limited", "n1-limited", row is not None and limited is not None,
           f"row={'found' if row is not None else 'missing'}; Limited={'shown' if limited is not None else 'missing'}; texts={all_texts()[:25]}")

    # A queued agent message offers Discard, and discarding cancels its run.
    queued = find(re.escape(QUEUED_TITLE))
    discard = None
    if queued is not None:
        tap(queued)
        wait_for(QUEUED_TEXT, 45)
        discard = wait_for(r"^Discard$", 20, exact=False)
        time.sleep(2)
    record("discard", "n2-discard", discard is not None,
           f"message={'shown' if find(QUEUED_TEXT) is not None else 'missing'}; Discard={'shown' if discard is not None else 'missing'}; texts={all_texts()[:25]}")
    gone = None
    if discard is not None:
        tap(discard)
        deadline = time.time() + 30
        while time.time() < deadline:
            root = dump()
            # A discarded run is no longer queued, so the button goes; the server decides the rest.
            if find(r"^Discard$", root) is None:
                gone = True
                break
            time.sleep(2)
        time.sleep(2)
    record("discarded", "n3-discarded", gone is not None,
           f"after Discard: message={'still shown' if find(QUEUED_TEXT) is not None else 'gone'}; texts={all_texts()[:25]}")

    # The environment page lists the machines it is linked to.
    adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW",
        "-d", f"t3nitro://settings/environments/{environment_id()}", NITRO)
    heading = wait_for(r"^Linked from ", 30)
    linked = None
    for _ in range(4):
        linked = find(re.escape(LINKED_LABEL))
        if linked is not None:
            break
        adb("shell", "input", "swipe", "540", "1600", "540", "700", "300")
        time.sleep(2)
    time.sleep(1)
    record("linked", "n4-linked", heading is not None and linked is not None,
           f"heading={'shown' if heading is not None else 'missing'}; link={'shown' if linked is not None else 'missing'}; texts={all_texts()[:30]}")
    to_thread_list()


try:
    nitro_fork_feature_checks()
except Exception as error:  # A broken check must not hide the steps after it.
    results.append({"step": "nitro-fork-features", "passed": False, "detail": repr(error)})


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
