"""Proves over-the-air updates of the Nitro app on an Android emulator, against the real Expo server.

Uses only adb, uiautomator dumps and screencap, like emulator_test.py. Every check saves a
screenshot and a line in results.json; a person still has to look at the screenshots.
fork-nitro-ota-proof.yml publishes each update when this script writes want-<name>, and answers
with have-<name>. The release-key APK is the one a release would ship; the proof APK also trusts
the key that signs these test updates.

Usage: ota_proof.py <release-key.apk> <proof.apk> <package> <signal-dir> <out-dir>
"""

import json
import os
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

release_apk, apk, package, signals, out = sys.argv[1:6]
ACTIVITY = "com.t3tools.nitrotrial.MainActivity"
THREAD = "Make remote coding feel local"
QUESTION = "Pick the fixture banner"
DRAFT = "Unsent draft 4711"
CHANGED = "Nitro UI 0.6.1, over the air"
results = []


def adb(*args, check=True):
    proc = subprocess.run(["adb", *args], capture_output=True, text=True, timeout=180)
    if check and proc.returncode != 0:
        raise RuntimeError(f"adb {' '.join(args)} failed: {proc.stderr or proc.stdout}")
    return proc.stdout


def dump():
    raw = subprocess.run(["adb", "exec-out", "uiautomator", "dump", "/dev/tty"],
                         capture_output=True, text=True, timeout=60).stdout
    try:
        return ET.fromstring(raw[raw.find("<?xml"): raw.rfind(">") + 1])
    except ET.ParseError:
        return ET.fromstring("<hierarchy/>")


def find(pattern, root=None):
    for node in (root if root is not None else dump()).iter("node"):
        if any(re.search(pattern, node.get(key, "")) for key in ("text", "content-desc")):
            return node
    return None


def wait_for(pattern, seconds=40):
    deadline = time.time() + seconds
    while time.time() < deadline:
        node = find(pattern)
        if node is not None:
            return node
        time.sleep(1)
    return None


def tap(node):
    left, top, right, bottom = map(int, re.findall(r"\d+", node.get("bounds")))
    adb("shell", "input", "tap", str((left + right) // 2), str((top + bottom) // 2))


def texts():
    return [n.get("text") or n.get("content-desc") for n in dump().iter("node")
            if n.get("text") or n.get("content-desc")]


def record(name, passed, detail):
    name = f"{len(results) + 1:02d}-{name}"
    with open(os.path.join(out, f"{name}.png"), "wb") as handle:
        handle.write(subprocess.run(["adb", "exec-out", "screencap", "-p"], capture_output=True, timeout=60).stdout)
    results.append({"name": name, "passed": bool(passed), "detail": detail})
    print(f"{'PASS' if passed else 'FAIL'} {name}: {detail}", flush=True)
    with open(os.path.join(out, "results.json"), "w") as handle:
        json.dump(results, handle, indent=2)


def log():
    """The updater's own lines since the last clear_log()."""
    return adb("logcat", "-d", "-v", "time", "-s", "T3ForkUpdates")


def clear_log():
    with open(os.path.join(out, "updates.log"), "a") as handle:
        handle.write(log())
    adb("logcat", "-c", check=False)


def wait_log(pattern, seconds=60):
    deadline = time.time() + seconds
    while time.time() < deadline:
        found = re.search(pattern, log())
        if found:
            return found.group(0)
        time.sleep(1)
    return None


def pid():
    return adb("shell", "pidof", package, check=False).strip()


def launch():
    adb("shell", "am", "start", "-W", "-n", f"{package}/{ACTIVITY}")


def start():
    """Leaves the app the way a user does before ending it, then opens it again."""
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    time.sleep(2)
    adb("shell", "am", "force-stop", package)
    clear_log()
    launch()


def metered(value):
    for line in adb("shell", "cmd", "netpolicy", "list", "wifi-networks").splitlines():
        if ";" in line:
            adb("shell", "cmd", "netpolicy", "set", "metered-network", line.rsplit(";", 1)[0], value)
    time.sleep(3)


def publish(name):
    open(os.path.join(signals, f"want-{name}"), "w").close()
    deadline = time.time() + 600
    while not os.path.exists(os.path.join(signals, f"have-{name}")):
        if time.time() > deadline or os.path.exists(os.path.join(signals, "failed")):
            raise RuntimeError(f"update {name} was not published")
        time.sleep(1)


def about():
    adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", "t3nitro://settings/about", package)
    wait_for(r"^Nitro UI ", 30)
    time.sleep(1)
    return texts()


def home():
    for _ in range(6):
        if find(re.escape(THREAD)) is not None:
            return True
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        time.sleep(1)
    launch()
    return wait_for(re.escape(THREAD), 30) is not None


def restart_from_home():
    """Taps Restart in the notice on Home and returns the process ids before and after."""
    clear_log()
    before = pid()
    button = wait_for(r"^Restart$", 30)
    if button is None:
        return before, before
    tap(button)
    deadline = time.time() + 60
    while time.time() < deadline and pid() in ("", before):
        time.sleep(0.5)
    return before, pid()


def pair():
    with open(os.path.join(signals, "pairing")) as handle:
        url = handle.read()
    host = url.split("#", 1)[0].rstrip("/").removeprefix("http://")
    local = wait_for(r"^Connect locally instead$", 40)
    if local is not None:
        tap(local)
    fields, deadline = [], time.time() + 30
    while time.time() < deadline and len(fields) < 2:
        fields = [n for n in dump().iter("node") if "EditText" in n.get("class", "")]
        time.sleep(1)
    for field, value in zip(fields, (host, url.split("#token=", 1)[1])):
        tap(field)
        time.sleep(1)
        adb("shell", "input", "text", value)
        time.sleep(1)
    for _ in range(4):
        add = find(r"^Add environment$")
        if add is None:
            break
        tap(add)
        if wait_for(re.escape(THREAD), 20) is not None:
            break
    return home()


def editor():
    return next((n for n in dump().iter("node") if "EditText" in n.get("class", "")), None)


def leave_draft():
    tap(wait_for(re.escape(THREAD)))
    time.sleep(4)
    field = editor()
    tap(field)
    time.sleep(1)
    adb("shell", "input", "text", DRAFT.replace(" ", "%s"))
    time.sleep(1)
    typed = find(re.escape(DRAFT)) is not None
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    return typed and home()


def draft_is_there():
    tap(wait_for(re.escape(THREAD)))
    found = wait_for(re.escape(DRAFT), 20) is not None
    return found


def on_apk(lines):
    return CHANGED not in lines and "Nitro UI 0.6.1" in lines and "Installed app" not in lines


def offered(seconds=20):
    return wait_for(r"^Update ready$", seconds) is not None


def restart_is_held():
    """Types an answer to the agent's question, looks at Home, then takes the answer back."""
    tap(wait_for(re.escape(QUESTION)))
    wait_for(r"Which banner should the fixture page show", 30)
    fields = [n for n in dump().iter("node") if "EditText" in n.get("class", "")]
    # The question's field is above the composer's.
    top = lambda node: int(re.findall(r"\d+", node.get("bounds"))[1])
    tap(min(fields, key=top))
    time.sleep(1)
    adb("shell", "input", "text", "keep")
    typed = wait_for(r"^keep$", 10) is not None
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    home()
    time.sleep(1)
    held = find(r"^Update ready$") is None
    record("restart-held-for-answer", typed and held, f"answer typed={typed}; notice hidden={held}")
    tap(wait_for(re.escape(QUESTION)))
    tap(wait_for(r"^keep$", 20))
    for key in ["KEYCODE_MOVE_END"] + ["KEYCODE_DEL"] * 6:
        adb("shell", "input", "keyevent", key)
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    home()
    back = offered(10)
    record("restart-back-without-answer", back, f"notice shown={back}")


def main():
    adb("shell", "settings", "put", "global", "hide_error_dialogs", "1")
    # Mobile data counts as metered, and the app downloads by itself only on an unmetered network.
    adb("shell", "svc", "data", "disable")
    metered("false")

    adb("install", "-r", release_apk)
    launch()
    record("paired", pair(), f"texts={texts()[:12]}")
    # Pairing runs past the first check, so this one starts from a settled app.
    start()
    asked = wait_log(r"no update on nitro-ota-test[^\n]*")
    record("draft-left", leave_draft(), f"typed {DRAFT!r}; log={asked}")

    publish("other")
    start()
    line = wait_log(r"(no update on|downloaded|leaves)[^\n]*")
    record("other-runtime-not-offered", line is not None and line.startswith("no update on") and home()
           and not offered(3), f"log={line}")

    publish("good")
    start()
    line = wait_log(r"(downloaded|leaves) update[^\n]*", 90)
    record("release-key-refuses-test-key", line is not None and "its signature is not valid" in line and home()
           and not offered(3), f"log={line}")

    adb("install", "-r", apk)
    metered("true")
    start()
    line = wait_log(r"(waits for an unmetered network|downloaded update)[^\n]*")
    record("waits-on-metered-network", line is not None and line.startswith("waits"), f"log={line}")
    metered("false")

    start()
    line = wait_log(r"downloaded update[^\n]*", 90)
    record("offered-on-home", line is not None and offered(), f"log={line}")
    lines = about()
    record("offered-in-about", on_apk(lines) and "Update ready" in lines, f"still runs the APK; texts={lines}")
    home()
    restart_is_held()

    before, after = restart_from_home()
    first = wait_log(r"starts update[^\n]*", 30)
    # The user is gone again before the update can show that it works, and Android ends the app.
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    time.sleep(2)
    settled = re.search(r"keeps update", log())
    adb("shell", "am", "force-stop", package)
    clear_log()
    launch()
    second = wait_log(r"(starts|drops) update[^\n]*", 30)
    kept = wait_log(r"keeps update[^\n]*", 40)
    record("left-early-keeps-update", before != after and first and settled is None and second
           and "left=1" in second and kept and home(), f"pid {before} -> {after}; log={first}; {second}; {kept}")
    record("draft-kept", draft_is_there(), f"looked for {DRAFT!r}")
    home()
    lines = about()
    record("update-in-about", CHANGED in lines and "Installed app" in lines, f"texts={lines}")
    start()
    started = wait_log(r"starts update[^\n]*", 30)
    kept = wait_log(r"keeps update[^\n]*", 40)
    record("update-stays", started and kept and home(), f"after a cold start: {started}; {kept}")

    start()
    for _ in range(2):
        wait_log(r"starts update[^\n]*", 30)
        time.sleep(1)
        adb("shell", "am", "crash", package)
        time.sleep(3)
        clear_log()
        launch()
    dropped = wait_log(r"drops update[^\n]*", 30)
    lines = about()
    record("two-crashes-fall-back", dropped is not None and on_apk(lines), f"log={dropped}; texts={lines}")

    # An install changes the install time also for the same file, which is what a new APK does.
    adb("install", "-r", apk)
    start()
    wait_log(r"downloaded update[^\n]*", 90)
    start()
    running = wait_log(r"starts update[^\n]*", 30)
    adb("install", "-r", apk)
    clear_log()
    launch()
    wait_log(r"downloaded update[^\n]*", 90)
    started = re.search(r"starts update[^\n]*", log())
    lines = about()
    record("new-apk-drops-update", running and started is None and on_apk(lines),
           f"before the install={running}; after={started}; texts={lines}")

    for name, reason in (("unsigned", "it has no signature"), ("forged", "its signature is not valid")):
        publish(name)
        start()
        line = wait_log(r"(downloaded|leaves) update[^\n]*", 60)
        record(f"{name}-refused", line is not None and reason in line and home(), f"log={line}")

    for name, reason in (("throws", r"it threw while starting[^\n]*"), ("hangs", r"it did not show the app[^\n]*")):
        publish(name)
        start()
        line = wait_log(r"downloaded update[^\n]*", 90)
        home()
        shown = offered()
        restart_from_home()
        if name == "hangs":
            time.sleep(8)
            record("hangs-blank", find(re.escape(THREAD)) is None, "the broken update shows nothing")
        dropped = wait_log(r"drops update[^\n]*" + reason, 60)
        back = wait_for(re.escape(THREAD), 60) is not None
        record(f"{name}-falls-back", line and shown and dropped and back, f"log={line}; {dropped}")
        lines = about()
        record(f"{name}-runs-apk", on_apk(lines), f"texts={lines}")
        home()
        start()
        again = wait_log(r"(leaves|downloaded|starts) update[^\n]*", 60)
        record(f"{name}-not-tried-again", again is not None and "it failed before" in again and home(), f"log={again}")
    clear_log()


try:
    main()
except Exception as error:  # Keep the screenshots and results so far.
    record("stopped", False, repr(error))
sys.exit(0 if all(result["passed"] for result in results) else 1)
