"""Drives the release's Nitro APK on an Android emulator: basic use, Home and the other fork features, formulas, the usage widget and read aloud, then the in-place update from the React Native app it replaces.

Uses only adb, uiautomator dumps and screencap. Every step saves a screenshot, the view
hierarchy and a line in results.json; a person still has to look at the screenshots.
Steps 7 to 13 put the last React Native release on a clean slate, pair it, change its settings,
leave drafts, install Nitro over it and check that Nitro keeps the computer, its login, the
settings and the drafts. One file cannot be read at first, so Nitro has to say so and fetch it on
the next launch. Step 14 repeats the update with a damaged settings database.
Steps p1 to p4 run before the update: a paired computer stays paired and listed when one address's
pairing ends, the server or the phone restarts, or Android's Keystore does not answer.
The final checks pair three isolated Homes and open their shared shortcuts after a cold start.
When Android permits the update, the signed .246 app does the pairing before Nitro replaces it.

Usage: emulator_test.py <nitro.apk> <old-app.apk> <out-dir> <pairing-url> <server-base-dir>
"""

import collections
import contextlib
import datetime
import hashlib
import json
import os
import re
import shlex
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zlib

# Nitro replaces the React Native app (FORK in the upgrade steps), so both have one package id.
# -PnitroApplicationId sets it; the classes keep the Gradle namespace.
NITRO = FORK = "com.t3tools.t3code.preview"
NITRO_ACTIVITY = "com.t3tools.nitrotrial.MainActivity"
DRAFT = "Upgrade draft 4711 kept"
THREAD_TITLE = "Make remote coding feel local"
THREAD_BODY = re.compile(r"612 tests passed|remote-first command center|Moonbase", re.I)
PROMPT = "Respond with exactly: first fixture turn complete"
REPLY = "first fixture turn complete"

nitro_apk, fork_apk, out, pairing_url, server_base = sys.argv[1:6]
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


def find(pattern, root=None, exact=False, package=None):
    root = root if root is not None else dump()
    for node in root.iter("node"):
        if package is not None and node.get("package") != package:
            continue
        for value in (node.get("text", ""), node.get("content-desc", "")):
            if not value:
                continue
            if (exact and value.strip() == pattern) or (not exact and re.search(pattern, value, re.I)):
                return node
    return None


def wait_for(pattern, seconds=60, exact=False, package=None):
    deadline = time.time() + seconds
    while time.time() < deadline:
        node = find(pattern, exact=exact, package=package)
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


def launch(package=NITRO):
    adb("shell", "am", "start", "-W", "-n", f"{package}/{NITRO_ACTIVITY}")


def editors(root=None, package=None):
    root = root if root is not None else dump()
    return [n for n in root.iter("node") if "EditText" in n.get("class", "")
            and (package is None or n.get("package") == package)]


def type_text(value):
    adb("shell", "input", "text", value.replace(" ", "%s"))


def enter_pairing(fields, address, token):
    for field, value in zip(fields, (address, token)):
        tap(field)
        time.sleep(1)
        try:
            adb("shell", "input", "text", value)
        except (RuntimeError, subprocess.SubprocessError):
            raise RuntimeError("Could not enter pairing details") from None
        time.sleep(1)


def send_button():
    """The send button has no accessibility label: it is the rightmost clickable view in the composer."""
    root = dump()
    field = next(iter(editors(root)), None)
    if field is None:
        return None
    top = int(re.findall(r"\d+", field.get("bounds"))[1])
    row = [n for n in root.iter("node") if n.get("clickable") == "true"
           and int(re.findall(r"\d+", n.get("bounds"))[1]) >= top - 40]
    return max(row, key=lambda n: tuple(int(v) for v in re.findall(r"\d+", n.get("bounds"))[2:4]), default=None)


def hold(node):
    left, top, right, bottom = map(int, re.findall(r"\d+", node.get("bounds")))
    x, y = str((left + right) // 2), str((top + bottom) // 2)
    adb("shell", "input", "swipe", x, y, x, y, "1200")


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
shot("02a-form")
dump("02a-form")
enter_pairing(fields, host, code)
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
if paired is None and len(editors(package=NITRO)) >= 2:
    adb("shell", "am", "force-stop", NITRO)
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
    send = send_button()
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


def scroll_to(pattern, tries=8):
    for _ in range(tries):
        node = find(pattern)
        if node is not None:
            return node
        adb("shell", "input", "swipe", "540", "1600", "540", "900", "300")
        time.sleep(1)
    return find(pattern)


def nitro_fork_feature_checks():
    to_thread_list()
    # A thread whose provider hit its usage limit reads Limited in the list.
    row = wait_for(re.escape(LIMITED_TITLE), 30)
    limited = find(r"^Limited")
    record("limited", "n1-limited", row is not None and limited is not None,
           f"row={'found' if row is not None else 'missing'}; Limited={'shown' if limited is not None else 'missing'}; texts={all_texts()[:25]}")

    # A queued agent message folds to its sender's row, which offers Discard; discarding cancels its run.
    queued = find(re.escape(QUEUED_TITLE))
    discard = None
    sender = None
    if queued is not None:
        tap(queued)
        wait_for(QUEUED_TEXT, 45)
        discard = wait_for(r"^Discard$", 20, exact=False)
        # A plain user bubble never names a sender; the agent row's label is the sender's title.
        sender = find(re.escape(THREAD_TITLE))
        time.sleep(2)
    record("discard", "n2-discard", discard is not None and sender is not None,
           f"message={'shown' if find(QUEUED_TEXT) is not None else 'missing'}; agent row sender={'shown' if sender is not None else 'missing'}; "
           f"Discard={'shown' if discard is not None else 'missing'}; texts={all_texts()[:25]}")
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

    # Each computer has a separate list of linked environments.
    adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW",
        "-d", f"t3nitro://settings/environments/{environment_id()}", NITRO)
    wait_for(r"^Routes$", 30)
    row = scroll_to(r"^Linked environments$")
    if row is not None:
        tap(row)
    linked = wait_for(re.escape(LINKED_LABEL), 30)
    record("linked", "n4-linked", row is not None and linked is not None,
           f"row={row is not None}; link={linked is not None}; texts={all_texts()[:30]}")
    to_thread_list()


try:
    nitro_fork_feature_checks()
except Exception as error:  # A broken check must not hide the steps after it.
    results.append({"step": "nitro-fork-features", "passed": False, "detail": repr(error)})


# Goals, one-off follow-ups, files in answers and pull request routing, against
# seed-nitro-goal-and-questions.ts. Each check saves its screen.
GOAL_TITLE = "Keep the fixture suite green"
QUESTION_TITLE = "Pick the fixture banner"
STREAM_TITLE = "Follow the long fixture stream"
BANNER = "fixture-banner.png"


def open_listed_thread(title):
    to_thread_list()
    unfolded = False
    for _ in range(6):
        root = dump()
        row = find(re.escape(title), root)
        if row is not None:
            tap(row)
            time.sleep(3)
            return True
        # Running threads are folded into one row at the end of the list.
        working = find(r"^Working$", root)
        if working is not None and not unfolded:
            tap(working)
            unfolded = True
        else:
            adb("shell", "input", "swipe", "540", "1700", "540", "900", "300")
        time.sleep(1)
    return False


def push_banner():
    """A made-up two-colour PNG in Download, where Android's file picker finds it."""
    width, height = 480, 240
    rows = b"".join(b"\0" + (b"\x2f\x6f\xed" if y < height // 2 else b"\xf4\xb4\x2c") * width for y in range(height))
    chunk = lambda kind, data: struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    local = os.path.join(out, BANNER)
    with open(local, "wb") as handle:
        handle.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
                     + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))
    adb("push", local, f"/sdcard/Download/{BANNER}")
    adb("shell", "content", "call", "--uri", "content://media", "--method", "scan_volume", "--arg", "external_primary", check=False)


def attach_banner():
    """Attaches the banner to the question through Choose Files; the card's button is above the composer's."""
    buttons = [n for n in dump().iter("node") if n.get("content-desc", "").strip() == "Add attachment"]
    if not buttons:
        return False
    tap(min(buttons, key=lambda n: int(re.findall(r"\d+", n.get("bounds"))[1])))
    files = wait_for("Choose Files", 10, exact=True)
    if files is None:
        return False
    tap(files)
    picked = wait_for(re.escape(BANNER), 15)
    if picked is None:
        # The picker can open on Recent, which lists nothing yet.
        roots = find(r"^Show roots$")
        if roots is not None:
            tap(roots)
            downloads = wait_for("Downloads", 10, exact=True)
            if downloads is not None:
                tap(downloads)
        picked = wait_for(re.escape(BANNER), 15)
    shot("g5a-file-picker")
    if picked is None:
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        return False
    tap(picked)
    return wait_for(f"Remove {BANNER}", 20, exact=True) is not None


def goal_checks():
    # The pill above the composer opens the goal sheet: objective, usage, Copy, Resume and Clear.
    opened = open_listed_thread(GOAL_TITLE)
    pill = wait_for(r"^Goal paused", 30)
    heading = None
    if pill is not None:
        tap(pill)
        heading = wait_for("Goal objective", 15, exact=True)
        time.sleep(1)
    root = dump()
    rows = {label: find(label, root, exact=True) is not None for label in ("Copy goal", "Resume goal", "Clear goal")}
    usage = find(r"184k / 500k tokens", root)
    state = find("Goal paused", root, exact=True)
    record("goal-sheet", "g1-goal-sheet", heading is not None and usage is not None and state is not None and all(rows.values()),
           f"thread={opened}; pill={'shown' if pill is not None else 'missing'}; objective={'shown' if heading is not None else 'missing'}; "
           f"usage={'shown' if usage is not None else 'missing'}; state={'shown' if state is not None else 'missing'}; rows={rows}; texts={all_texts()[:25]}")

    # Clear goal closes the sheet and sends /goal clear; the composer's draft stays empty.
    clear = find("Clear goal", exact=True)
    sent = None
    if clear is not None:
        tap(clear)
        sent = wait_for(r"/goal clear", 30)
        time.sleep(2)
    closed = find("Goal objective", exact=True) is None
    drafts = [n.get("text", "") for n in editors()]
    record("goal-clear", "g2-goal-clear", sent is not None and closed and not any("/goal" in text for text in drafts),
           f"/goal clear={'sent' if sent is not None else 'missing'}; sheet closed={closed}; editors={drafts}; texts={all_texts()[:25]}")


def follow_up_checks():
    # While a turn runs, a long press on Send offers the other follow-up mode for this message.
    opened = open_listed_thread(STREAM_TITLE)
    field = next(iter(editors()), None)
    menu = queue = None
    if field is not None:
        tap(field)
        time.sleep(1)
        type_text("Stream the long fixture")
        time.sleep(1)
        # A streaming thread is rarely idle enough for a dump, so the places come from before it.
        open_send = send_button()
        if open_send is not None:
            tap(open_send)
            time.sleep(6)
            tap(next(iter(editors()), field))
            time.sleep(2)
            type_text("Then sum it up")
            time.sleep(2)
            hold(open_send)
            time.sleep(1)
            shot("g3a-send-menu")
            menu = wait_for("Steer now", 60, exact=True)
            queue = find("Queue", exact=True)
    record("send-menu", "g3-send-menu", menu is not None and queue is not None,
           f"thread={opened}; Steer now={'shown' if menu is not None else 'missing'}; Queue={'shown' if queue is not None else 'missing'}; texts={all_texts()[:25]}")

    # Picking Queue there queues this one message, though the setting stays on Steer.
    queued = None
    if queue is not None:
        tap(queue)
        queued = wait_for(r"^1 queued$", 60)
    record("send-queued", "g4-send-queued", queued is not None,
           f"queue pill={'shown' if queued is not None else 'missing'}; texts={all_texts()[:25]}")
    stop = find("Stop agent", exact=True)
    if stop is not None:
        tap(stop)
        time.sleep(3)


def question_checks():
    push_banner()
    opened = open_listed_thread(QUESTION_TITLE)
    asked = wait_for(r"Which banner should the fixture page show", 30)
    attached = asked is not None and attach_banner()
    # Choosing an option replaces the written answer, so its file moves to the thread's composer.
    moved = False
    if attached:
        option = find(r"^The blue one, .*\(not selected\)$")
        if option is not None:
            tap(option)
            moved = wait_for(f"Open {BANNER}", 15, exact=True) is not None
            shot("g5b-file-moved")
    again = moved and attach_banner()
    typed = None
    if again:
        # The card's field is above the composer's.
        fields = sorted(editors(), key=lambda n: int(re.findall(r"\d+", n.get("bounds"))[1]))
        tap(fields[0])
        time.sleep(1)
        type_text("Use the attached banner")
        typed = wait_for(r"^Use the attached banner$", 10)
    record("question-file", "g5-question-file", again and typed is not None,
           f"thread={opened}; question={'shown' if asked is not None else 'missing'}; attached={attached}; "
           f"moved to composer by an option={moved}; attached again={again}; answer typed={typed is not None}; texts={all_texts()[:30]}")

    # The answer reaches the thread with its file, and the card goes.
    submit = find("Submit answer", exact=True)
    answered = None
    if typed is not None and submit is not None:
        tap(submit)
        deadline = time.time() + 60
        while time.time() < deadline and answered is None:
            root = dump()
            if find("Submit answer", root, exact=True) is None:
                answered = find(r"Use the attached banner", root)
            time.sleep(1)
        time.sleep(3)
    stored = subprocess.run(
        ["sqlite3", "-readonly", os.path.join(server_base, "userdata", "statev2.sqlite"),
         "SELECT json_extract(payload_json, '$.attachments[0].name') FROM orchestration_v2_projection_messages "
         "WHERE message_id = 'async-answer:fixture-banner-question'"],
        capture_output=True, text=True, timeout=20,
    ).stdout.strip() if server_base != "-" else ""
    record("question-answered", "g6-question-answered", answered is not None and stored == BANNER,
           f"answer={'shown' if answered is not None else 'missing'}; file on the server's message={stored or 'missing'}; texts={all_texts()[:30]}")


def routing_checks():
    # The fixture has one paired computer. Its permission is set in a menu on the routing page.
    def show_routing():
        open_link("settings/environments")
        row = scroll_to(r"^Pull request routing$")
        if row is None:
            return False
        tap(row)
        return wait_for(r"^Only turn on environments you trust", 20) is not None

    changed = False
    if show_routing():
        menu = wait_for(r".+ pull request routing$|^Off$", 15)
        if menu is not None:
            tap(menu)
            if tap_option("Read and act"):
                changed = wait_for("Read and act", 10, exact=True) is not None
    adb("shell", "am", "force-stop", NITRO)
    launch()
    wait_for(THREAD_TITLE, 60)
    saved = show_routing() and wait_for("Read and act", 15, exact=True) is not None
    record("pull-request-routing", "g7-pull-request-routing", changed and saved,
           f"Read and act selected={changed}; still selected after a restart={saved}; texts={all_texts()[:30]}")
    to_thread_list()


def open_link(path):
    adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", f"t3nitro://{path}", NITRO)
    time.sleep(3)


def usage_widget_ids():
    """Ids of placed usage widgets, from the system's widget service."""
    text = adb("shell", "dumpsys", "appwidget", check=False)
    placed = text.split("Widgets:", 1)[-1]
    return [int(block.group(1)) for block in re.finditer(r"id=(\d+)(?:(?!\bid=).)*?SubscriptionUsageWidgetProvider", placed, re.S)]


def bounds(node):
    return tuple(map(int, re.findall(r"\d+", node.get("bounds"))))


def screen_pixels():
    return subprocess.run(["adb", "exec-out", "screencap"], capture_output=True, timeout=60).stdout


def ink(raw, box):
    """Pixels inside `box` that stand out from its background, as (x, y) in the box. `raw` is screen_pixels()."""
    width, height = struct.unpack("<II", raw[:8])
    pixels = memoryview(raw)[len(raw) - width * height * 4:]
    left, top, right, bottom = box
    # The rounded corners of a formula's card are no ink.
    edge = 24
    rows = [bytes(pixels[(y * width + left + edge) * 4:(y * width + right - edge) * 4]) for y in range(top, bottom)]
    paper = collections.Counter(row[x:x + 3] for row in rows for x in range(0, len(row), 4)).most_common(1)[0][0]
    return {(x // 4, y) for y, row in enumerate(rows) for x in range(0, len(row), 4)
            if sum(abs(row[x + part] - paper[part]) for part in range(3)) > 150}


def ink_height(marks):
    return max(y for _, y in marks) - min(y for _, y in marks) + 1 if marks else 0


def choose_percentage(option):
    """Sets Percentage on the usage widget's page."""
    open_link("settings/usage-widget")
    row = scroll_to(r"^Percentage$", 12)
    if row is None:
        return False
    tap(row)
    return tap_option(option)


def tap_option(title):
    option = wait_for(title, 10, exact=True)
    if option is None:
        return False
    tap(option)
    time.sleep(1)
    return True


def on_home_screen(pattern, seconds=30):
    """Goes to the launcher and looks for `pattern` on its pages. A widget may take a moment to follow."""
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    time.sleep(3)
    deadline = time.time() + seconds
    while True:
        # A widget's own texts carry the app's package, so only the screen around them is the launcher's.
        root = dump()
        node = find(pattern, root) if find(r".", root, package=launcher_package()) is not None else None
        if node is not None or time.time() > deadline:
            return node
        adb("shell", "input", "swipe", "900", "1200", "150", "1200", "300")
        time.sleep(3)


def fixture_database(base=server_base):
    return sqlite3.connect(os.path.join(base, "userdata", "statev2.sqlite"), timeout=20)


def latest_run(thread):
    database = fixture_database()
    row = database.execute("SELECT run_id, status FROM orchestration_v2_projection_runs WHERE thread_id = ? "
                           "ORDER BY ordinal DESC LIMIT 1", (thread,)).fetchone()
    database.close()
    return row or (None, None)


def leave_stop_unanswered(thread):
    """Runs a real Replay turn on the server, then sets it going again with a Stop its agent has not
    answered. Replay always answers, and a seeded run would end when the server starts."""
    subprocess.run(["node", "apps/server/src/bin.ts", "thread", "send", thread, "Lift the twelve crates.",
                    "--base-dir", server_base], capture_output=True, text=True, timeout=60, check=True)
    deadline = time.time() + 40
    run = None
    while time.time() < deadline:
        run, status = latest_run(thread)
        if status == "completed" and run != "run:fixture-stop":
            break
        time.sleep(1)
    else:
        raise RuntimeError(f"the Replay turn did not finish: {latest_run(thread)}")
    going = "status = 'running', completed_at = NULL, payload_json = json_set(payload_json, '$.status', 'running', '$.completedAt', json('null'))"
    database = fixture_database()
    with database:
        database.execute(f"UPDATE orchestration_v2_projection_runs SET {going} WHERE run_id = ?", (run,))
        database.execute(f"UPDATE orchestration_v2_projection_nodes SET {going} WHERE run_id = ? AND kind = 'root_turn'", (run,))
        database.execute(f"UPDATE orchestration_v2_projection_provider_turns SET {going} WHERE thread_id = ?", (thread,))
        database.execute(f"UPDATE orchestration_v2_projection_run_attempts SET {going.replace('completed_at = NULL, ', '')} WHERE run_id = ?", (run,))
        ordinal = 1 + database.execute("SELECT MAX(ordinal) FROM orchestration_v2_turn_item_positions WHERE thread_id = ?", (thread,)).fetchone()[0]
        now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        item = f"fixture:turn-item:{thread}-stop"
        payload = {"id": item, "threadId": thread, "runId": run, "nodeId": None, "providerThreadId": None, "providerTurnId": None,
                   "nativeItemRef": None, "parentItemId": None, "ordinal": ordinal, "status": "completed", "title": None,
                   "startedAt": now, "completedAt": now, "updatedAt": now, "type": "run_interrupt_request",
                   "message": "Stop requested", "unresponsiveAt": now}
        database.execute("INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json) "
                         "VALUES (?, ?, ?, ?, 'run_interrupt_request', 'completed', ?, ?)", (item, thread, run, ordinal, now, json.dumps(payload)))
        database.execute("INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal) VALUES (?, ?, ?)", (thread, item, ordinal))
    database.close()


def daily_parity_checks():
    # Formulas are drawn; with Render math off, a reply shows them as typed.
    opened = open_listed_thread("Work out the fixture ramp") and wait_for(r"The ramp loses height", 30) is not None
    time.sleep(3)
    # The formula's label is its source either way, so only the picture tells: an integral with a
    # fraction stands more than twice as high as a line of text, which its plain source would be.
    formula = find(r"^\$\$.*int_0") if opened else None
    closing = find(r"^That third is the share")
    picture = screen_pixels()
    marks = ink(picture, bounds(formula)) if formula is not None else set()
    line = ink_height(ink(picture, bounds(closing))) if closing is not None else 0
    drawn = len(marks) > 1000 and line > 0 and ink_height(marks) > 2 * line
    record("math-drawn", "h1-math-drawn", drawn,
           f"thread={opened}; formula ink={len(marks)} pixels, {ink_height(marks)} high; a text line is {line} high")
    math_drawn = results[-1]
    open_link("settings/appearance")
    row = scroll_to(r"^Render math$")
    if row is not None:
        tap(row)
        time.sleep(2)
        shot("h2a-math-setting")
    open_listed_thread("Work out the fixture ramp")
    source = wait_for(r"\$\$", 20)
    # The same place without the setting must look different, so h1 saw the formula and nothing else.
    same_place = ink(screen_pixels(), bounds(formula)) if formula is not None else marks
    math_drawn["passed"] = math_drawn["passed"] and len(marks - same_place) > 1000
    math_drawn["detail"] += f"; {len(marks - same_place)} of its pixels are gone with Render math off"
    record("math-off", "h2-math-off", row is not None and source is not None,
           f"setting={'shown' if row is not None else 'missing'}; source={'shown' if source is not None else 'missing'}; texts={all_texts()[:25]}")
    open_link("settings/appearance")
    row = scroll_to(r"^Render math$")
    if row is not None:
        tap(row)

    # The page for the usage widget lists the accounts; Percentage: Used shows in its preview.
    open_link("settings/usage-widget")
    account = wait_for(r"^Codex · ", 40)
    chosen = None
    choose_percentage("Used")
    open_link("settings/usage-widget")
    for _ in range(8):
        chosen = find(r"\d+% used$")
        if chosen is not None:
            break
        adb("shell", "input", "swipe", "540", "700", "540", "1700", "300")
        time.sleep(1)
    record("usage-widget-page", "h3-usage-widget-page", account is not None and chosen is not None,
           f"account={'shown' if account is not None else 'missing'}; preview in used percent={'shown' if chosen is not None else 'missing'}; texts={all_texts()[:30]}")

    # Placed on the home screen it shows the same accounts, and its launcher settings open its page.
    add = scroll_to(r"^Add to home screen$")
    if add is not None:
        tap(add)
        time.sleep(4)
        shot("h4a-pin-dialog")
        confirm = find(r"^Add to home screen$|^Add automatically$|^Add$", package=launcher_package())
        if confirm is not None:
            tap(confirm)
            time.sleep(3)
    ids = usage_widget_ids()
    placed = on_home_screen(r"\d+% used$")
    shot("h4b-widget-placed")
    # A new widget draws itself once. Only a refresh from the app makes it follow a later change.
    launch()
    changed = placed is not None and choose_percentage("Remaining")
    followed = on_home_screen(r"\d+% left$") if changed else None
    left_over = find(r"\d+% used$")
    record("usage-widget-home", "h4-usage-widget-home",
           bool(ids) and placed is not None and followed is not None and left_over is None,
           f"placed widgets={ids}; used percent={'shown' if placed is not None else 'missing'}; Remaining chosen={changed}; "
           f"widget followed={followed is not None and left_over is None}; texts={all_texts()[:30]}")
    page = None
    if ids:
        # Percentage left the page scrolled down, and an open page keeps its place.
        launch()
        to_thread_list()
        adb("shell", "am", "start", "-n", f"{NITRO}/com.t3tools.nitrotrial.UsageWidgetConfigureActivity",
            "--ei", "appWidgetId", str(ids[0]))
        page = wait_for(r"^Home screen widget 1$", 20) or scroll_to(r"^Home screen widget 1$", 4)
        shot("h4c-widget-settings")
    results[-1]["passed"] = results[-1]["passed"] and page is not None
    results[-1]["detail"] += f"; launcher settings open its page={page is not None}"
    launch()

    # An agent that has not answered Stop: the thread says so, and Force stop asks before it acts.
    # A running app would fetch the thread while the Replay turn ends, and never see the edit after it.
    adb("shell", "am", "force-stop", NITRO)
    leave_stop_unanswered("fixture-stop")
    launch()
    wait_for(THREAD_TITLE, 60)
    opened = open_listed_thread("Stop the fixture crane")
    silent = wait_for(r"^Not responding to Stop$", 30) if opened else None
    button = find(r"^Force stop the agent$")
    record("force-stop", "h5-force-stop", silent is not None and button is not None,
           f"thread={opened}; status={'shown' if silent is not None else 'missing'}; "
           f"Force stop={'shown' if button is not None else 'missing'}; texts={all_texts()[:25]}")
    if button is not None:
        tap(button)
        asked = wait_for(r"^Force stop the agent\?$", 10) is not None
        shot("h5a-force-stop-question")
        confirmed = asked and tap_option("Force stop")
        time.sleep(4)
        shot("h5b-force-stopped")
        after = latest_run("fixture-stop")[1]
        gone = find(r"^Not responding to Stop$") is None
        results[-1]["passed"] = results[-1]["passed"] and confirmed and after != "running" and gone
        results[-1]["detail"] += f"; asked first={asked}; confirmed={confirmed}; run is then {after}; status gone={gone}"
    launch()


def launcher_package():
    text = adb("shell", "cmd", "package", "resolve-activity", "--brief", "-c", "android.intent.category.HOME", "-a", "android.intent.action.MAIN")
    return text.strip().splitlines()[-1].split("/")[0]


# Read aloud, against seed-nitro-read-aloud.ts and made-up-speech.mjs. The emulator has no speaker,
# so the proof is the phone's media session, whose position only moves while audio data plays.
READ_ALOUD_TITLE = "Read the harbor notes"


def media_session():
    """Nitro's media session as (is playing, position in ms), or None while it has none."""
    text = adb("shell", "dumpsys", "media_session", check=False)
    match = re.search(r"t3-read-aloud.*?PlaybackState \{state=(?:[A-Z_]+\()?(\d+).*?position=(\d+)", text, re.S)
    return (match.group(1) == "3", int(match.group(2))) if match else None


def speech_requests():
    if server_base == "-":
        return []
    with open(os.path.join(server_base, "server.log"), errors="replace") as handle:
        return [line.strip() for line in handle if line.startswith("made-up-speech:")]


def tap_labelled(pattern, seconds=15):
    node = wait_for(pattern, seconds)
    if node is not None:
        tap(node)
    return node is not None


def wait_playing(playing, seconds=15):
    """Waits for the media session to play or pause. Needs no quiet screen, unlike `wait_for`."""
    deadline = time.time() + seconds
    while time.time() < deadline:
        now = media_session()
        if now is not None and now[0] == playing:
            return True
        time.sleep(1)
    return False


def moving(seconds=4):
    """Whether audio plays on: the session plays and its position grows."""
    first = media_session()
    time.sleep(seconds)
    second = media_session()
    grew = first is not None and second is not None and second[0] and second[1] > first[1] + 1000
    return grew, f"{first} -> {second}"


def read_aloud_checks():
    # Settings, Voice, Read aloud: choose a hosted provider on the paired computer.
    adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", "t3nitro://settings/voice", NITRO)
    page = False
    for _ in range(4):
        row = find(r"^Read aloud$")
        if row is not None:
            tap(row)
            page = wait_for(r"^Speech provider$", 15) is not None
            break
        adb("shell", "input", "swipe", "540", "1600", "540", "800", "300")
        time.sleep(1)
    shot("r1a-read-aloud-off")
    chosen = page and tap_labelled(r"^Speech provider$")
    if chosen:
        time.sleep(2)
        shot("r1b-speech-provider")
        chosen = tap_labelled(r"^Grok TTS$") and tap_labelled(r"^Use Grok TTS$")
    detail = wait_for(r"^Grok TTS via ", 20) if chosen else None
    voice = wait_for(r"^Voice$", 20) if detail is not None else None
    record("read-aloud-settings", "r1-read-aloud-settings", detail is not None and voice is not None,
           f"page={page}; provider={'chosen' if detail is not None else 'missing'}; voices listed={voice is not None}; texts={all_texts()[:30]}")

    # A finished reply has a speaker button. Its speech is made on the server and streamed here. The
    # screen has to stay readable while it reads: a bar that keeps sending accessibility events never
    # lets `uiautomator dump` (or TalkBack) settle, and the dump then finds nothing.
    opened = open_listed_thread(READ_ALOUD_TITLE) and wait_for(r"The fixture harbor opens", 45) is not None
    started = opened and tap_labelled(r"^Read aloud$") and wait_playing(True, 30)
    playing, positions = moving()
    shot("r2a-reading-aloud")
    asked_at = time.time()
    bar = find(r"^Reading aloud$") if started else None
    read_in = time.time() - asked_at
    still_playing = media_session()
    record("reading-aloud", "r2-reading-aloud", playing and bar is not None and still_playing is not None and still_playing[0],
           f"thread={opened}; plays={started}; session {positions}; screen read in {read_in:.1f} s while playing: "
           f"bar={'shown' if bar is not None else 'missing'}; session then {still_playing}; server made {speech_requests()[-1:]}")

    # Headphones pause it, which holds the position. The bar's own button then resumes and pauses.
    adb("shell", "cmd", "media_session", "dispatch", "pause")
    by_key = wait_playing(False)
    before = media_session()
    time.sleep(3)
    held = by_key and before is not None and media_session() == before
    paused = wait_for(r"^Paused$", 20)
    # The reply's speaker button has the same label, but it stops a reading that plays. The bar is below it.
    labelled = [n for n in dump().iter("node") if n.get("content-desc") == "Resume reading" or n.get("text") == "Resume reading"]
    button = max(labelled, key=lambda n: int(re.findall(r"\d+", n.get("bounds"))[1]), default=None)
    reply = find(r"The fixture harbor opens")
    resumed = by_button = False
    if button is not None:
        tap(button)
        resumed = wait_playing(True) and moving()[0]
        tap(button)
        by_button = wait_playing(False)
    record("read-aloud-paused", "r3-read-aloud-paused", held and paused is not None and resumed and by_button,
           f"paused by headphones={by_key}, held at {before}={held}; bar says Paused={paused is not None}; "
           f"resumed by its button={resumed}; paused by its button={by_button}; session {media_session()}")

    # A tap on a later word reads on from there: the server is asked for speech from that sentence, or
    # the audio already made is opened there. The phone's stream starts at 0 again either way.
    asked = len(speech_requests())
    before = media_session()
    playing = False
    if button is not None and reply is not None:
        tap(button)
        playing = wait_playing(True)
        left, top, right, bottom = map(int, re.findall(r"\d+", reply.get("bounds")))
        adb("shell", "input", "tap", str(left + (right - left) // 3), str(top + (bottom - top) * 2 // 5))
    time.sleep(4)
    later = speech_requests()[asked:]
    jumped, positions = moving(3)
    after = media_session()
    restarted = before is not None and after is not None and after[1] < before[1]
    record("read-aloud-jump", "r4-read-aloud-jump",
           playing and jumped and restarted and not any("fixture harbor opens" in line for line in later),
           f"resumed={playing}; session before {before}, after {positions}; asked again for {later}")

    # Off screen it reads on, with a media notification.
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    time.sleep(6)
    background, positions = moving(5)
    # Pause and Play off screen, where Android lets only a foreground service go on playing.
    adb("shell", "cmd", "media_session", "dispatch", "pause")
    held = wait_playing(False)
    adb("shell", "cmd", "media_session", "dispatch", "play")
    resumed, resumed_positions = (wait_playing(True) and moving(5)) or (False, "never played again")
    adb("shell", "cmd", "statusbar", "expand-notifications")
    time.sleep(3)
    notified = "channel=t3_read_aloud" in adb("shell", "dumpsys", "notification", "--noredact", check=False)
    shot("r5-read-aloud-background")
    adb("shell", "cmd", "statusbar", "collapse")
    launch()
    time.sleep(3)
    adb("shell", "cmd", "media_session", "dispatch", "pause")
    stopped = tap_labelled(r"^Stop reading$", 20)
    time.sleep(2)
    record("read-aloud-background", "r5a-read-aloud-stopped",
           background and held and resumed and notified and stopped and media_session() is None,
           f"session off screen {positions}; paused there={held}, played on {resumed_positions}; notification={notified}; Stop tapped={stopped}; session after Stop={media_session()}")

    # Swiped away while it reads: JavaScript ends with the screen, so Android itself has to stop.
    again = tap_labelled(r"^Read aloud$") and wait_playing(True, 30)
    reading, positions = moving(3)
    served = "ReadAloudService" in adb("shell", "dumpsys", "activity", "services", NITRO, check=False)
    adb("shell", "input", "keyevent", "KEYCODE_APP_SWITCH")
    time.sleep(3)
    shot("r6a-recent-apps")
    # Injected swipes up do not remove the app there, so its Clear all button does, which ends the
    # task the same way. It is left of the last app. `dumpsys activity recents` lists the tasks left.
    task_gone = False
    for _ in range(5):
        clear = find(r"^Clear all$")
        if clear is not None:
            tap(clear)
        else:
            adb("shell", "input", "swipe", "250", "1200", "900", "1200", "400")
        time.sleep(4)
        task_gone = f"{NITRO}/" not in adb("shell", "dumpsys", "activity", "recents", check=False)
        if task_gone:
            break
    after = media_session()
    service_after = "ReadAloudService" in adb("shell", "dumpsys", "activity", "services", NITRO, check=False)
    record("read-aloud-swiped-away", "r6-read-aloud-swiped-away",
           again and reading and served and task_gone and after is None and not service_after,
           f"reading={reading} {positions}; service={served}; task gone={task_gone}; then session={after}, service={service_after}")
    launch()
    time.sleep(8)
    to_thread_list()


for checks in (goal_checks, follow_up_checks, question_checks, routing_checks, daily_parity_checks, read_aloud_checks):
    try:
        checks()
    except Exception as error:  # A broken check must not hide the steps after it.
        results.append({"step": checks.__name__, "passed": False, "detail": repr(error)})


# 7 to 13 replace the React Native app with Nitro in place, the way a phone updates.
def tap_action(label, package):
    """Taps the header button, not the screen title that carries the same words."""
    root = dump()
    nodes = [n for n in root.iter("node") if n.get("package") == package
             and label in (n.get("text", "").strip(), n.get("content-desc", "").strip())]
    nodes.sort(key=lambda n: (n.get("content-desc", "").strip() != label, n.get("clickable") != "true"))
    if nodes:
        tap(nodes[0])
    return bool(nodes)


def dismiss_permission_prompts():
    for _ in range(3):
        deny = find(r"^Don.t allow$")
        if deny is None:
            return
        tap(deny)
        time.sleep(2)


def import_log():
    lines = adb("logcat", "-d", "-s", "ForkLegacyImport:*", check=False).splitlines()
    return [line for line in lines if "ForkLegacyImport" in line][-5:]


def read_root(path):
    """Reads an app's private file, which the emulator's debuggable system image allows."""
    return subprocess.run(["adb", "exec-out", f"su 0 cat {path} 2>/dev/null"], capture_output=True, timeout=180).stdout


def as_root(command):
    adb("shell", "su 0 sh -c " + shlex.quote(command))


def write_root(path, data):
    """Writes an app's private file with the owner and label of the app's own files."""
    with tempfile.NamedTemporaryFile() as handle:
        handle.write(data)
        handle.flush()
        adb("push", handle.name, "/data/local/tmp/seed")
    folder = os.path.dirname(path)
    as_root(f"mkdir -p {folder} && cat /data/local/tmp/seed > {path} && "
         f"chown $(stat -c %u:%g {OLD_FILES}) {folder} {path} && chcon $(stat -c %C {OLD_FILES}) {folder} {path}")


OLD_FILES = f"/data/data/{FORK}/files"
OLD_DATABASE = f"{OLD_FILES}/SQLite/t3code-client.db"
OLD_DRAFTS = f"{OLD_FILES}/composer-drafts/drafts.json"
OLD_REVIEWS = f"{OLD_FILES}/pull-request-drafts/drafts.json"
NEW_CHAT = "Unsent new chat 5823 kept"
REVIEWS = {"[\"fixture\",\"t3code\",\"\",\"example/repo\",7]": {"summary": "Fixture review 6391", "comment": "", "comments": []}}
MODEL = {"instanceId": "devReplay", "model": "multi-turn"}
# Old settings beside the color scheme, which step 8 picks in the app itself. The first four have
# another name in Nitro. Every value differs from Nitro's default.
OLD_SETTINGS = {
    "themeId": "grove", "darkThemeId": "ocean", "markdownFontSize": 18, "projectGroupingEnabled": False,
    "codeFontSize": 14, "codeWordBreak": True, "followUpBehavior": "queue", "composerEnterBehavior": "newline",
    "notificationsOnlyWhenNeeded": True, "streamingHapticsEnabled": True, "resizeImageAttachments": False,
    "usageLimitsShowUsed": True, "hiddenNavigationTabs": ["issues"], "threadSearchHistory": ["fixture search"],
}
NEW_SETTINGS = {
    "theme": "dark", "lightThemeId": "grove", "darkThemeId": "ocean", "baseFontSize": 18,
    "projectGroupingMode": "separate", "lastModelSelection": MODEL,
    **{key: value for key, value in OLD_SETTINGS.items()
       if key not in ("themeId", "darkThemeId", "markdownFontSize", "projectGroupingEnabled")},
}


def seed_old_app():
    """Adds settings and an unsent new chat to the stopped old app's own files. Returns its saved color scheme."""
    with tempfile.TemporaryDirectory() as folder:
        local = os.path.join(folder, "client.db")
        for suffix in ("", "-wal"):
            with open(local + suffix, "wb") as handle:
                handle.write(read_root(OLD_DATABASE + suffix))
        database = sqlite3.connect(local)
        # The new settings stay in the write-ahead log, as after a stop on a real phone.
        database.execute("PRAGMA wal_autocheckpoint = 0")
        payload = json.loads(database.execute("SELECT payload FROM client_preferences").fetchone()[0])
        scheme = payload.get("themeMode")
        payload.update(OLD_SETTINGS)
        for key in ("lightThemeId", "baseFontSize", "projectGroupingMode"):
            payload.pop(key, None)
        database.execute("UPDATE client_preferences SET payload = ?", (json.dumps(payload),))
        database.commit()
        with open(local + "-wal", "rb") as handle:
            write_root(OLD_DATABASE + "-wal", handle.read())
        # Android rebuilds this index of the log.
        as_root(f"rm -f {OLD_DATABASE}-shm")
        database.close()
    document = json.loads(read_root(OLD_DRAFTS))
    document["stickyModelSelection"] = MODEL
    document["drafts"]["new-task:fixture"] = {
        "text": NEW_CHAT, "attachments": [], "modelSelection": MODEL,
        "project": {"environmentId": environment_id(), "projectId": "t3code", "createdAt": "2026-12-27T08:00:00.000Z"},
        "workspaceSelection": {"mode": "worktree", "branch": "main", "worktreePath": None},
    }
    write_root(OLD_DRAFTS, json.dumps(document).encode())
    write_root(OLD_REVIEWS, json.dumps({"version": 1, "drafts": REVIEWS}).encode())
    as_root(f"chmod 000 {OLD_REVIEWS}")
    return scheme


def nitro_file(name):
    raw = read_root(f"/data/data/{NITRO}/files/{name}")
    return json.loads(raw) if raw else {}


def launcher():
    """The home screen icon's activity, which has to stay for the icon to stay in place."""
    return adb("shell", "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN",
               "-c", "android.intent.category.LAUNCHER", FORK, check=False).split()[-1:]


def wait_for_notice(seconds):
    deadline = time.time() + seconds
    while time.time() < deadline:
        notice = find(r"^Some old data is missing$", package=FORK)
        if notice is not None:
            return notice
        dismiss_permission_prompts()
        time.sleep(2)
    return None


def upgrade_checks():
    # 7. The React Native app takes Nitro's place on a clean slate and starts.
    adb("uninstall", NITRO)
    adb("install", fork_apk)
    adb("shell", "monkey", "-p", FORK, "-c", "android.intent.category.LAUNCHER", "1")
    time.sleep(12)
    record(7, "07-old-app", alive(FORK), f"old app alive={alive(FORK)}")

    fork_host = pairing_url.split("#", 1)[0].rstrip("/").removeprefix("http://")
    minted = subprocess.run(
        ["bash", ".github/fork-nitro/server.sh", "pair", server_base, fork_host.rsplit(":", 1)[1]],
        capture_output=True, text=True, timeout=120, check=True,
    ).stdout.strip().splitlines()[-1]
    fork_code = minted.split("#token=", 1)[1]

    # 8. It pairs like a first-time user, leaves a draft in the seeded thread and turns dark.
    adb("shell", "am", "force-stop", FORK)
    adb("shell", "monkey", "-p", FORK, "-c", "android.intent.category.LAUNCHER", "1")
    clear_system_dialogs()
    # A first launch shows the welcome screen; an updated install shows "No environments
    # connected" with an Add environment button. Both lead to the address and code form.
    fields = []
    deadline = time.time() + 120
    while time.time() < deadline:
        dismiss_permission_prompts()
        root = dump()
        fields = editors(root, FORK)
        if len(fields) >= 2:
            break
        step = (find(r"^Connect locally instead$", root, package=FORK)
                or find(r"^Add environment$", root, package=FORK))
        if step is not None:
            tap(step)
        time.sleep(3)
    shot("08a-fork-form")
    dump("08a-fork-form")
    enter_pairing(fields, fork_host, fork_code)
    title = None
    for _ in range(4):
        if len(fields) < 2 or not tap_action("Add environment", FORK):
            break
        # The form closes once pairing finishes; then the header button is gone.
        time.sleep(10)
        if find(r"^Add environment$", package=FORK) is None:
            break
    if len(fields) >= 2:
        title = wait_for(THREAD_TITLE, 15, package=FORK)
    # The old app can stay off the thread list after pairing; Back returns to it. Press it only
    # while the old app has focus.
    for _ in range(4):
        if title is not None or len(fields) < 2:
            break
        if FORK in adb("shell", "dumpsys", "window", "displays", check=False).split("mCurrentFocus", 1)[-1][:200]:
            adb("shell", "input", "keyevent", "KEYCODE_BACK")
        else:
            adb("shell", "monkey", "-p", FORK, "-c", "android.intent.category.LAUNCHER", "1")
        title = wait_for(THREAD_TITLE, 20, package=FORK)
    body = typed = None
    if title is not None:
        tap(title)
        body = wait_for(THREAD_BODY.pattern, 45, package=FORK)
        field = next(iter(editors(package=FORK)), None)
        if field is not None:
            tap(field)
            time.sleep(1)
            type_text(DRAFT)
            time.sleep(2)
            typed = find(DRAFT, package=FORK)
    if title is not None:
        shot("08b-fork-draft")
        dump("08b-fork-draft")
    # The old app saves drafts 200 ms after the last edit; hide the keyboard and give it time.
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    time.sleep(4)
    adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", "t3code-preview://settings/appearance", FORK)
    dark = wait_for(r"^Dark appearance$", 30, package=FORK)
    if dark is not None:
        tap(dark)
        time.sleep(4)
    if dark is not None:
        shot("08-fork-paired")
    adb("shell", "am", "force-stop", FORK)
    scheme = seed_old_app()
    record(8, "08-old-app-seeded",
           title is not None and body is not None and typed is not None and scheme == "dark",
           f"fields={len(fields)}; thread={'found' if title is not None else 'missing'}; "
           f"messages={'found' if body is not None else 'missing'}; draft typed={typed is not None}; "
           f"saved color scheme={scheme}")

    # 9. Nitro installs over it with the same package id and signature and lists the computer
    # without pairing again.
    before = adb("shell", "dumpsys", "package", FORK, check=False)
    icon = launcher()
    proc = subprocess.run(["adb", "install", "-r", nitro_apk], capture_output=True, text=True, timeout=300)
    after = adb("shell", "dumpsys", "package", FORK, check=False)
    version = lambda text: re.findall(r"versionCode=\d+|versionName=\S+", text)[:2]
    launch(FORK)
    clear_system_dialogs()
    # The unreadable reviews are named once; everything else came along behind the dialog.
    notice = wait_for_notice(60)
    named = find(r"Unsent pull request reviews", package=FORK) is not None
    only = find(r"Paired computers|Unsent messages|\u2022 Settings", package=FORK) is None
    shot("09a-notice")
    dump("09a-notice")
    close = find("OK", exact=True, package=FORK) if notice is not None else None
    if close is not None:
        tap(close)
        time.sleep(2)
    listed = wait_for(THREAD_TITLE, 90, package=FORK)
    dismiss_permission_prompts()
    listed = listed or wait_for(THREAD_TITLE, 15, package=FORK)
    pair_form = next((n for n in (find("Connect locally instead", exact=True, package=FORK), find("Pairing code", exact=True, package=FORK),
                                  find("Add environment", exact=True, package=FORK)) if n is not None), None)
    record(9, "09-upgraded", proc.returncode == 0 and listed is not None and pair_form is None
           and close is not None and named and only and launcher() == icon,
           f"install={proc.returncode} {(proc.stdout + proc.stderr).strip()[-200:]}; before={version(before)}; "
           f"after={version(after)}; thread row={'found' if listed is not None else 'missing'}; "
           f"pairing form={'shown' if pair_form is not None else 'absent'}; notice={'shown' if notice is not None else 'missing'}, "
           f"names the reviews={named}, only them={only}; launcher={icon} -> {launcher()}; import log={import_log()}; "
           f"texts={all_texts()[:20]}")

    # 10. The thread opens with its messages, so the imported login reaches the server.
    opened = None
    if listed is not None:
        tap(listed)
        opened = wait_for(THREAD_BODY.pattern, 45, package=FORK)
        time.sleep(3)
    record(10, "10-upgraded-thread", opened is not None, f"message text={'found' if opened is not None else 'missing'}")

    # 11. The draft left in the old app is in Nitro's composer.
    kept = find(DRAFT, package=FORK) if opened is not None else None
    record(11, "11-upgraded-draft", kept is not None,
           f"draft={'kept' if kept is not None else 'missing'}; editors={[labels(n) for n in editors(package=FORK)]}")

    # 12. Nitro uses the old app's settings. Its own file is the proof; the screenshot shows the look.
    saved = nitro_file("preferences.json")
    wrong = {key: saved.get(key) for key, value in NEW_SETTINGS.items() if saved.get(key) != value}
    adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", "t3nitro://settings/appearance", FORK)
    time.sleep(5)
    record(12, "12-upgraded-settings", not wrong, f"settings checked={len(NEW_SETTINGS)}; wrong={wrong}")

    # 13. The unsent new chat waits in Nitro's list, also after a restart. The restart fetches the
    # reviews, which can be read now, and says nothing more.
    unread = nitro_file("pull-request-drafts.json")
    adb("shell", "am", "force-stop", FORK)
    as_root(f"chmod 600 {OLD_REVIEWS}")
    # Earlier Nitro builds kept reviews in cache. A retry must save both drafts
    # in documents even if the user never opens the review screen.
    cached_reviews = {
        '["fixture","t3code","","example/repo",8]': {"summary": "Cached review", "comment": "", "comments": []},
    }
    write_root(f"/data/data/{FORK}/cache/t3code/pull-request-drafts.json",
               json.dumps({"version": 1, "drafts": cached_reviews}).encode())
    launch()
    unsent = wait_for(re.escape(NEW_CHAT), 60, package=FORK)
    again = wait_for_notice(6)
    reviews = nitro_file("pull-request-drafts.json").get("drafts")
    # Not a check: whether Android lets the old app back over Nitro without a reinstall.
    back = subprocess.run(["adb", "install", "-r", fork_apk], capture_output=True, text=True, timeout=300)
    record(13, "13-upgraded-new-chat", unsent is not None and unread == {}
           and reviews == {**REVIEWS, **cached_reviews} and again is None,
           f"new chat={'listed' if unsent is not None else 'missing'}; reviews before the restart={unread}, after={reviews}; "
           f"notice={'shown again' if again is not None else 'not repeated'}; import log={import_log()}; texts={all_texts()[:20]}; "
           f"old app over Nitro={(back.stdout + back.stderr).strip()[-200:]}")


def damaged_database_check():
    # 14. With a damaged database the old app saves its settings beside it. Nitro takes those.
    adb("uninstall", FORK)
    adb("install", fork_apk)
    adb("shell", "monkey", "-p", FORK, "-c", "android.intent.category.LAUNCHER", "1")
    time.sleep(12)
    adb("shell", "am", "force-stop", FORK)
    as_root(f"rm -f {OLD_DATABASE}-wal {OLD_DATABASE}-shm")
    write_root(OLD_DATABASE, b"not a database " * 1024)
    adb("shell", "monkey", "-p", FORK, "-c", "android.intent.category.LAUNCHER", "1")
    time.sleep(8)
    dismiss_permission_prompts()
    adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", "t3code-preview://settings/appearance", FORK)
    dark = wait_for(r"^Dark appearance$", 45, package=FORK)
    if dark is not None:
        tap(dark)
        time.sleep(4)
    shot("14a-old-app-dark")
    dump("14a-old-app-dark")
    adb("shell", "am", "force-stop", FORK)
    still_damaged = read_root(OLD_DATABASE).startswith(b"not a database")
    adb("install", "-r", nitro_apk)
    # The old app's link opens Nitro too.
    adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", "t3code-preview://settings/appearance", FORK)
    notice = wait_for_notice(12)
    theme = nitro_file("preferences.json").get("theme")
    record(14, "14-damaged-database", still_damaged and theme == "dark" and notice is None,
           f"dark picked in the old app={dark is not None}; database still damaged={still_damaged}; theme={theme}; "
           f"notice={'shown' if notice is not None else 'absent'}; import log={import_log()}; texts={all_texts()[:20]}")


SECOND_PORT = "13999"


def phone_sessions(base=server_base):
    """The phone's sign-ins on the server, with the time each last opened a connection."""
    database = fixture_database(base)
    rows = database.execute("SELECT session_id, last_connected_at FROM auth_sessions "
                            "WHERE proof_key_thumbprint IS NOT NULL AND revoked_at IS NULL").fetchall()
    database.close()
    return dict(rows)


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def connects(since, sessions=None, seconds=90, base=server_base):
    """Waits until the phone opens a connection after `since`. A cached list would also show without one."""
    deadline = time.time() + seconds
    while time.time() < deadline:
        for session, at in phone_sessions(base).items():
            if (sessions is None or session in sessions) and at is not None and at > since:
                return True
        time.sleep(2)
    return False


def server_command(command, base=server_base, port=None, *options):
    port = port or str(urllib.parse.urlsplit(pairing_url.split("#", 1)[0]).port)
    return subprocess.run(["bash", ".github/fork-nitro/server.sh", command, base, port, *options],
                          capture_output=True, text=True, timeout=180, check=True).stdout.strip()


def still_paired():
    """Whether the list shows the computer's threads and nothing asks to pair again."""
    listed = wait_for(THREAD_TITLE, 60) is not None
    asks = find(r"expired|^Pair again$|^No environments|^Connect locally instead$") is not None
    return listed and not asks


def pairing_checks():
    # p1. The same computer is paired at a second address, then the first pairing ends and only the
    # first address is left, like Wi-Fi with Tailscale off. The other pairing has to work there.
    port = str(urllib.parse.urlsplit(pairing_url.split("#", 1)[0]).port)
    first = set(phone_sessions())
    adb("reverse", f"tcp:{SECOND_PORT}", f"tcp:{port}")
    code = server_command("pair").splitlines()[-1].split("#token=", 1)[1]
    adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW",
        "-d", f"t3nitro://settings/environments/{environment_id()}", NITRO)
    wait_for(r"^Routes$", 30)
    row = scroll_to(r"^Add route$")
    if row is not None:
        tap(row)
        time.sleep(3)
    fields = editors(package=NITRO)
    enter_pairing(fields, f"127.0.0.1:{SECOND_PORT}", code)
    since = utc_now()
    second = set()
    for _ in range(3):
        tap_action("Add route", NITRO)
        time.sleep(8)
        second = set(phone_sessions()) - first
        if second:
            break
    added = bool(second) and connects(since, second, 60)
    if added and not editors(package=NITRO):
        shot("p1a-second-address")
    adb("shell", "am", "force-stop", NITRO)
    time.sleep(2)
    database = fixture_database()
    with database:
        database.executemany("UPDATE auth_sessions SET expires_at = '2026-01-01T00:00:00.000Z' WHERE session_id = ?",
                             [(session,) for session in first])
    database.close()
    adb("reverse", "--remove", f"tcp:{SECOND_PORT}")
    since = utc_now()
    launch()
    back = connects(since, second)
    paired = still_paired()
    record("p1", "p1-other-pairing", added and back and paired,
           f"second address paired={added}; first pairing ended={len(first)}; connected with the other pairing={back}; "
           f"listed without asking to pair={paired}; texts={all_texts()[:20]}")

    # p2. The server is gone for a while and comes back.
    server_command("stop")
    time.sleep(20)
    away = still_paired()
    shot("p2a-server-off")
    since = utc_now()
    server_command("up")
    back = connects(since)
    record("p2", "p2-server-restarted", away and back and still_paired(),
           f"listed while the server was off={away}; reconnected by itself={back}; texts={all_texts()[:20]}")

    # p3. Android's Keystore does not answer while the app starts. The computers must not be gone,
    # and must not be saved over, then or on the next launch.
    adb("shell", "am", "force-stop", NITRO)
    before = set(phone_sessions())
    as_root("stop keystore2")
    since = utc_now()
    launch()
    # Without its Keystore the app cannot read a sign-in, so a connection means nothing was tested.
    out_of_reach = not connects(since, seconds=8) and adb("shell", "getprop", "init.svc.keystore2").strip() == "stopped"
    shot("p3a-keystore-off")
    since = utc_now()
    as_root("start keystore2")
    recovered = connects(since)
    listed = still_paired()
    adb("shell", "am", "force-stop", NITRO)
    since = utc_now()
    launch()
    kept = connects(since) and still_paired()
    record("p3", "p3-keystore", out_of_reach and recovered and listed and kept and set(phone_sessions()) == before,
           f"Keystore off and no sign-in={out_of_reach}; connected once the Keystore was back={recovered}; listed={listed}; kept on the next launch={kept}; "
           f"new sign-ins={len(set(phone_sessions()) - before)}; texts={all_texts()[:20]}")

    # p4. The phone restarts.
    adb("reboot")
    time.sleep(10)
    adb("wait-for-device")
    deadline = time.time() + 180
    while time.time() < deadline and adb("shell", "getprop", "sys.boot_completed", check=False).strip() != "1":
        time.sleep(3)
    time.sleep(15)
    adb("shell", "svc", "power", "stayon", "true")
    adb("shell", "input", "keyevent", "82")
    clear_system_dialogs()
    since = utc_now()
    launch()
    clear_system_dialogs()
    back = connects(since)
    record("p4", "p4-phone-restarted", back and still_paired(),
           f"reconnected={back}; texts={all_texts()[:20]}")


BASELINE = "0.1.19-nightly.20270102.246"
BASELINE_SHA256 = "986def4a8dd022c232effdb101cc3834af7e2106086ced5878305f3c746a98c3"
SHORTCUTS = {
    "Home": "Blue ledger 7241",
    "Technical CoS": "Blue blueprint 8512",
    "Harbor": "Blue manifest 3693",
}
EXPECTED_ACTIVITY_BUTTONS = frozenset({
    "Private activity Technical CoS",
    "Private activity Harbor",
})


def standalone_activity_rows(root, *, allow_expected=True):
    allowed = EXPECTED_ACTIVITY_BUTTONS if allow_expected else frozenset()
    return [
        node for node in root.iter("node")
        if node.get("package") == NITRO
        and (
            (node.get("text") or "") in ("Private activity", "Activity")
            or ("Private activity" in (node.get("text") or "")
                and (node.get("text") or "") not in allowed)
        )
    ]


def installed_nitro():
    package = adb("shell", "dumpsys", "package", NITRO)
    return (int(re.search(r"versionCode=(\d+)", package).group(1)),
            re.search(r"versionName=(\S+)", package).group(1))


def install_baseline(folder):
    apk = f"T3-Code-{BASELINE}-android.apk"
    path = os.path.join(folder, apk)
    url = f"https://github.com/issuelt/t3code/releases/download/v{BASELINE}/{apk}"
    subprocess.run(["curl", "-fsSL", "--retry", "3", "-o", path, url], timeout=180, check=True)
    with open(path, "rb") as handle:
        if hashlib.file_digest(handle, "sha256").hexdigest() != BASELINE_SHA256:
            raise RuntimeError("Unexpected .246 APK digest")
    adb("install", path)
    if installed_nitro() != (246, BASELINE):
        raise RuntimeError("The signed .246 baseline was not installed")


def pair_home(base, url, first):
    if first:
        launch()
        local = wait_for("^Connect locally instead$", 60, package=NITRO)
        if local is None:
            raise RuntimeError("Missing first-launch pairing action")
        tap(local)
    else:
        open_link("connections/new")
    deadline = time.time() + 30
    while time.time() < deadline:
        fields = editors(package=NITRO)
        if len(fields) == 2:
            break
        dismiss_permission_prompts()
    else:
        raise RuntimeError("Missing pairing fields")
    address, token = url.removeprefix("http://").split("/#token=", 1)
    enter_pairing(fields, address, token)
    since = utc_now()
    if not tap_action("Add environment", NITRO) or not connects(since, base=base):
        raise RuntimeError("Fixture did not connect")
    deadline = time.time() + 30
    while time.time() < deadline:
        root = dump()
        page = find(r"^Search threads$|^Environments$|^Settings$", root, package=NITRO)
        if page is not None and len(editors(root, NITRO)) < 2:
            return
        dismiss_permission_prompts()
    raise RuntimeError("Pairing form did not close")


def shortcut_rows(root):
    rows = {title: [] for title in SHORTCUTS}
    for node in root.iter("node"):
        if node.get("package") != NITRO:
            continue
        for title in rows:
            if title in (node.get("text"), node.get("content-desc")):
                rows[title].append(node)
    # Ordinary thread rows may repeat the project name. Only the opted-in row has this action.
    actions = [bounds(n) for n in root.iter("node") if n.get("package") == NITRO
               and "Private activity Harbor" in (n.get("text"), n.get("content-desc"))]
    rows["Harbor"] = [node for node in rows["Harbor"]
                      if any(top <= (bounds(node)[1] + bounds(node)[3]) // 2 <= bottom
                             for _, top, _, bottom in actions)]
    return rows


def shared_rows():
    deadline = time.time() + 60
    while True:
        rows = shortcut_rows(dump())
        if all(rows.values()) or time.time() >= deadline:
            return rows


def opened_message(marker):
    deadline = time.time() + 45
    while time.time() < deadline:
        root = dump()
        if (find(marker, root, exact=True, package=NITRO) is not None
                and find("Copy message", root, exact=True, package=NITRO) is not None):
            return True
    return False


def shared_home_checks():
    candidate = installed_nitro()
    # PR version codes are workflow run numbers. Android rejects a signed release downgrade.
    upgrade = candidate[0] >= 246
    if not upgrade and not candidate[1].startswith("0.0.0-pr."):
        raise RuntimeError("A release candidate must update .246 in place")
    with tempfile.TemporaryDirectory() as folder, contextlib.ExitStack() as cleanup:
        adb("uninstall", NITRO)
        if upgrade:
            install_baseline(folder)
        else:
            adb("install", nitro_apk)
        sessions = {}
        for index, machine in enumerate(("Amber", "Blue", "Green")):
            base = os.path.join(folder, machine)
            port = str(13801 + index)
            cleanup.callback(server_command, "stop", base, port)
            url = server_command("start", base, port, machine).splitlines()[-1]
            pair_home(base, url, index == 0)
            sessions[base] = set(phone_sessions(base))

        adb("shell", "am", "force-stop", NITRO)
        with open(os.path.join(folder, "Amber", "userdata", "environment-id")) as handle:
            stale = handle.read().strip()
        prefs = nitro_file("preferences.json")
        prefs.pop("homeOwner", None)
        prefs["homeHost"] = stale
        write_root(f"{OLD_FILES}/preferences.json", json.dumps(prefs).encode())
        if nitro_file("preferences.json") != prefs:
            raise RuntimeError("Could not stage the stale .246 preference")
        if upgrade:
            adb("install", "-r", nitro_apk)
        if installed_nitro() != candidate:
            raise RuntimeError("Candidate APK did not replace the baseline")
        since = utc_now()
        launch()
        connected = sum(connects(since, ids, base=base) for base, ids in sessions.items())
        rows = shared_rows()
        counts = {title: len(nodes) for title, nodes in rows.items()}
        private_activity = standalone_activity_rows(dump())
        source = "signed .246 upgrade" if upgrade else "fresh PR below version code 246, no upgrade"
        unique = all(n == 1 for n in counts.values()) and not private_activity
        record("shared-home", "s1-shared-home", connected == 3 and unique,
               f"{source}; candidate={candidate}; stale host=Amber; reconnected={connected}/3; rows={counts}; privateActivity={[n.get('text') for n in private_activity]}")
        if not unique:
            return
        for index, (label, marker) in enumerate(SHORTCUTS.items(), 2):
            if index > 2:
                adb("shell", "input", "keyevent", "KEYCODE_BACK")
                rows = shared_rows()
            opened = False
            if len(rows[label]) == 1:
                tap(rows[label][0])
                opened = opened_message(marker)
            record(f"shared-{index}", f"s{index}-shared-thread", opened,
                   f"{label} opened existing message {marker}={opened}")

        # Stop Green to simulate an offline secondary peer and verify cold-start upgrade resolution.
        server_command("stop", os.path.join(folder, "Green"), "13803")
        adb("shell", "am", "force-stop", NITRO)
        prefs = nitro_file("preferences.json")
        prefs.pop("homeOwner", None)
        prefs["homeHost"] = stale
        write_root(f"{OLD_FILES}/preferences.json", json.dumps(prefs).encode())
        since = utc_now()
        launch()
        online = sum(
            connects(since, sessions[os.path.join(folder, m)], base=os.path.join(folder, m))
            for m in ("Amber", "Blue")
        )
        rows = shared_rows()
        counts = {title: len(nodes) for title, nodes in rows.items()}
        private_activity = standalone_activity_rows(dump())
        opened = False
        if len(rows["Home"]) == 1:
            tap(rows["Home"][0])
            opened = opened_message(SHORTCUTS["Home"])
        record("shared-5", "s5-offline-peer",
               online == 2 and all(n == 1 for n in counts.values()) and not private_activity and opened,
               f"Green offline; reconnected={online}/2; rows={counts}; privateActivity={[n.get('text') for n in private_activity]}; opened={opened}")

        # Bring Green back and stop Blue (the owner) without clearing homeOwner.
        server_command("up", os.path.join(folder, "Green"), "13803")
        server_command("stop", os.path.join(folder, "Blue"), "13802")
        with open(os.path.join(folder, "Blue", "userdata", "environment-id")) as handle:
            blue_id = handle.read().strip()
        adb("shell", "am", "force-stop", NITRO)
        since = utc_now()
        launch()
        peers_online = sum(
            connects(since, sessions[os.path.join(folder, m)], base=os.path.join(folder, m))
            for m in ("Amber", "Green")
        )
        deadline = time.time() + 45
        while time.time() < deadline:
            offline_root = dump()
            if find("Home", offline_root, exact=True, package=NITRO) is not None:
                break
            time.sleep(1)
        else:
            offline_root = dump()
        saved_owner = (nitro_file("preferences.json").get("homeOwner") or {}).get("environmentId")
        kept_home = find("Home", offline_root, exact=True, package=NITRO) is not None
        no_review = find("Review Home conversations", offline_root, package=NITRO) is None
        no_activity = not standalone_activity_rows(offline_root, allow_expected=False)
        since = utc_now()
        server_command("up", os.path.join(folder, "Blue"), "13802")
        owner_back = connects(since, sessions[os.path.join(folder, "Blue")],
                              base=os.path.join(folder, "Blue"))
        rows = shared_rows()
        counts = {title: len(nodes) for title, nodes in rows.items()}
        opened = False
        if len(rows["Home"]) == 1:
            tap(rows["Home"][0])
            opened = opened_message(SHORTCUTS["Home"])
        record("shared-6", "s6-offline-owner",
               peers_online == 2 and saved_owner == blue_id and kept_home and no_review and no_activity
               and owner_back and all(n == 1 for n in counts.values()) and opened,
               f"Blue offline; peers={peers_online}/2; savedOwnerMatches={saved_owner == blue_id}; keptHome={kept_home}; noReview={no_review}; noActivity={no_activity}; ownerBack={owner_back}; rows={counts}; opened={opened}")


for step, checks in (("pairing", pairing_checks), ("upgrade", upgrade_checks), ("damaged database", damaged_database_check),
                     ("shared home", shared_home_checks)):
    try:
        checks()
    except Exception as error:  # noqa: BLE001 - every failure must still reach results.json.
        results.append({"step": step, "passed": False, "detail": f"{step} checks stopped: {error!r}"})

with open(os.path.join(out, "results.json"), "w") as handle:
    json.dump(results, handle, indent=2)
failed = [r["step"] for r in results if not r["passed"]]
print("FAILED steps:", failed if failed else "none")
sys.exit(1 if failed else 0)
