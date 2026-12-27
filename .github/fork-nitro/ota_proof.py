"""Proves over-the-air updates of the Nitro app on an Android emulator, against the real Expo server.

Uses only adb, uiautomator dumps and screencap, like emulator_test.py. Every check saves a
screenshot and a line in results.json; a person still has to look at the screenshots.
fork-nitro-ota-proof.yml publishes each update when this script writes want-<name>, and answers
with have-<name>.

Usage: ota_proof.py <nitro.apk> <package> <signal-dir> <out-dir>
"""

import json
import os
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

apk, package, signals, out = sys.argv[1:5]
ACTIVITY = "com.t3tools.nitrotrial.MainActivity"
THREAD = "Make remote coding feel local"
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


def start():
    clear_log()
    adb("shell", "am", "force-stop", package)
    adb("shell", "am", "start", "-W", "-n", f"{package}/{ACTIVITY}")


def publish(name):
    open(os.path.join(signals, f"want-{name}"), "w").close()
    deadline = time.time() + 600
    while not os.path.exists(os.path.join(signals, f"have-{name}")):
        if time.time() > deadline:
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
    adb("shell", "am", "start", "-W", "-n", f"{package}/{ACTIVITY}")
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


def main():
    adb("shell", "settings", "put", "global", "hide_error_dialogs", "1")
    adb("install", "-r", apk)
    start()
    record("paired", pair(), f"texts={texts()[:12]}")
    # Pairing runs past the first check, so this one starts from a settled app.
    start()
    asked = wait_log(r"no update on nitro-ota-test[^\n]*")
    record("draft-left", leave_draft(), f"typed {DRAFT!r}; log={asked}")

    publish("other")
    start()
    line = wait_log(r"(no update on|downloaded|leaves)[^\n]*")
    time.sleep(3)
    record("other-runtime-not-offered",
           line is not None and line.startswith("no update on") and home() and find(r"^Update ready$") is None,
           f"log={line}")

    publish("good")
    start()
    line = wait_log(r"downloaded update[^\n]*", 90)
    offered = wait_for(r"^Update ready$", 20)
    record("offered-on-home", line is not None and offered is not None, f"log={line}")
    lines = about()
    record("offered-in-about", on_apk(lines) and "Update ready" in lines, f"still runs the APK; texts={lines}")
    home()
    before, after = restart_from_home()
    started = wait_log(r"starts update[^\n]*", 30)
    kept = wait_log(r"keeps update[^\n]*", 40)
    record("restarted-into-update", before != after and started and kept and home(),
           f"pid {before} -> {after}; log={started}; {kept}")
    record("draft-kept", draft_is_there(), f"looked for {DRAFT!r}")
    home()
    lines = about()
    record("update-in-about", CHANGED in lines and "Installed app" in lines, f"texts={lines}")
    start()
    started = wait_log(r"starts update[^\n]*", 30)
    record("update-stays", started and home(), f"after a cold start: {started}")

    # An install changes the install time also for the same file, which is what a new APK does.
    clear_log()
    adb("install", "-r", apk)
    start()
    time.sleep(5)
    started = re.search(r"starts update[^\n]*", log())
    lines = about()
    record("new-apk-drops-update", started is None and on_apk(lines), f"log={started}; texts={lines}")

    for name, reason in (("throws", r"it threw while starting[^\n]*"), ("hangs", r"it did not show the app[^\n]*")):
        publish(name)
        home()
        start()
        # The good update comes back first when it was downloaded again after the install.
        line = wait_log(r"downloaded update[^\n]*", 90)
        offered = wait_for(r"^Update ready$", 20) is not None
        before, after = restart_from_home()
        if name == "hangs":
            time.sleep(8)
            record("hangs-blank", find(re.escape(THREAD)) is None, "the broken update shows nothing")
        dropped = wait_log(r"drops update[^\n]*" + reason, 60)
        back = wait_for(re.escape(THREAD), 60) is not None
        record(f"{name}-falls-back", line and offered and dropped and back, f"log={line}; {dropped}")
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
