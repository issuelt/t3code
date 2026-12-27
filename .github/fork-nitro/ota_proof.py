"""Proves over-the-air updates of the Nitro app on an Android emulator, against the real Expo server.

Uses only adb, uiautomator dumps and screencap, like emulator_test.py. Every check saves a
screenshot and a line in results.json; a person still has to look at the screenshots. Each
scenario prepares its own app, so one that fails does not take the later ones along.
fork-nitro-ota-proof.yml publishes each update when this script writes want-<name>, and answers
with have-<name> or failed-<name>. The release-key APK is the one a release would ship; the proof APK also trusts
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
        answer = f"{proc.stdout} {proc.stderr}".strip() or "nothing"
        raise RuntimeError(f"adb {' '.join(args)} exited with {proc.returncode} and said: {answer[-400:]}")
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
        root = dump()
        node = find(pattern, root)
        if node is not None:
            return node
        # A slow emulator shows "Pixel Launcher isn't responding" over the app.
        if find(r"isn't responding$", root) is not None and find(r"^Wait$", root) is not None:
            tap(find(r"^Wait$", root))
        time.sleep(1)
    return None


def need(pattern, seconds=40):
    node = wait_for(pattern, seconds)
    if node is None:
        raise RuntimeError(f"{pattern!r} is not on the screen; texts={texts()[:40]}")
    return node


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
    if not passed:
        with open(os.path.join(out, f"{name}.log"), "w") as handle:
            handle.write(adb("logcat", "-d", "-t", "600", check=False))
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


def network():
    """Whether Android counts the network in use as metered, with the line that says so."""
    state = adb("shell", "dumpsys", "connectivity", check=False)
    used = re.search(r"Active default network: (\d+)", state)
    if used is None:
        return "none", "no default network"
    for line in state.splitlines():
        if "Capabilities:" in line and re.search(rf"(network\{{{used.group(1)}\}}|- {used.group(1)}\])", line):
            return ("unmetered" if "NOT_METERED" in line else "metered"), line.strip()[:400]
    return "unknown", f"no line for network {used.group(1)}"


def wait_network(wanted, seconds):
    deadline = time.time() + seconds
    while network()[0] != wanted and time.time() < deadline:
        time.sleep(1)
    return network()[0] == wanted


def use_network(wanted):
    """Wi-Fi is unmetered on the emulator and mobile data is metered. Only the result counts."""
    if wait_network(wanted, 2):
        return
    on, off = ("wifi", "data") if wanted == "unmetered" else ("data", "wifi")
    adb("shell", "svc", on, "enable", check=False)
    adb("shell", "svc", off, "disable", check=False)
    if network()[0] == "unknown":
        # Leave the verdict to the app's own log line.
        time.sleep(10)
    elif not wait_network(wanted, 40):
        raise RuntimeError(f"the network did not become {wanted}: {network()}")


def need_internet():
    """Some emulators start with a Wi-Fi that reaches nothing. Turning it off and on gives it another try."""
    for _ in range(4):
        deadline = time.time() + 40
        while time.time() < deadline:
            if re.search(r"NetworkAgentInfo\{.*&IS_VALIDATED", network()[1]):
                return
            time.sleep(2)
        adb("shell", "svc", "wifi", "disable", check=False)
        time.sleep(3)
        adb("shell", "svc", "wifi", "enable", check=False)
    raise RuntimeError(f"the emulator has no internet: {network()}")


def publish(name):
    open(os.path.join(signals, f"want-{name}"), "w").close()
    deadline = time.time() + 300
    while not os.path.exists(os.path.join(signals, f"have-{name}")):
        if os.path.exists(os.path.join(signals, f"failed-{name}")) or time.time() > deadline:
            raise RuntimeError(f"update {name} was not published; see its step in the workflow")
        time.sleep(1)


def about():
    adb("shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", "t3nitro://settings/about", package)
    wait_for(r"^Nitro UI ", 30)
    time.sleep(1)
    return texts()


def home():
    for _ in range(6):
        root = dump()
        # The tab bar tells the list from an open thread, whose header has the title too.
        chats = find(r"^Chats$", root)
        if chats is not None:
            if find(re.escape(THREAD), root) is not None:
                return True
            tap(chats)
            time.sleep(1)
            adb("shell", "input", "swipe", "540", "900", "540", "1700", "300")
            time.sleep(1)
            continue
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
        time.sleep(1)
    launch()
    return wait_for(re.escape(THREAD), 30) is not None


def restart_into_update():
    """Taps Restart and returns the process ids before and after."""
    clear_log()
    before = pid()
    button = wait_for(r"^Restart$", 15)
    if button is None:
        # A warning about a busy computer takes the notice's place on Home, but not in About.
        about()
        button = need(r"^Update ready$", 15)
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


def editors():
    """The fields on the screen, from the top."""
    fields = [n for n in dump().iter("node") if "EditText" in n.get("class", "")]
    return sorted(fields, key=lambda n: int(re.findall(r"\d+", n.get("bounds"))[1]))


def open_thread(title):
    if not home():
        raise RuntimeError(f"the thread list is missing; texts={texts()[:40]}")
    for _ in range(5):
        row = find(re.escape(title))
        if row is not None:
            tap(row)
            time.sleep(4)
            return
        adb("shell", "input", "swipe", "540", "1700", "540", "900", "300")
        time.sleep(1)
    raise RuntimeError(f"no thread {title!r}; texts={texts()[:40]}")


def leave_draft():
    open_thread(THREAD)
    tap(editors()[-1])
    time.sleep(1)
    adb("shell", "input", "text", DRAFT.replace(" ", "%s"))
    typed = wait_for(re.escape(DRAFT), 10) is not None
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    return typed and home()


def draft_is_there():
    open_thread(THREAD)
    return wait_for(re.escape(DRAFT), 20) is not None


def on_apk(lines):
    return CHANGED not in lines and "Nitro UI 0.6.1" in lines and "Installed app" not in lines


def install(path):
    adb("install", "-r", "-g", path)
    # With the camera allowed, the pairing form shows live video, and uiautomator never gets a still screen.
    adb("shell", "pm", "revoke", package, "android.permission.CAMERA")


def offered(seconds=20):
    return wait_for(r"^Update ready$", seconds) is not None


def fresh():
    """The proof APK as if just installed: no update on disk and none given up on."""
    use_network("unmetered")
    install(apk)
    start()


def with_update():
    """The good update downloaded, started and confirmed."""
    fresh()
    if wait_log(r"downloaded update", 90) is None:
        raise RuntimeError(f"the good update was not downloaded; log={log()[-600:]}")
    start()
    if wait_log(r"keeps update", 60) is None:
        raise RuntimeError(f"the good update did not start; log={log()[-600:]}")


def pairing():
    adb("shell", "settings", "put", "global", "hide_error_dialogs", "1")
    need_internet()
    use_network("unmetered")
    install(release_apk)
    launch()
    with open(os.path.join(out, "connectivity.txt"), "w") as handle:
        handle.write(adb("shell", "dumpsys", "connectivity", check=False))
    record("paired", pair(), f"network={network()}; texts={texts()[:12]}")
    record("draft-left", leave_draft(), f"typed {DRAFT!r}")


def other_runtime():
    # The workflow published it before anything else. Nothing for this app's runtime exists yet.
    use_network("unmetered")
    install(apk)
    start()
    line = wait_log(r"(no update on|downloaded|leaves)[^\n]*")
    record("other-runtime-not-offered", line is not None and line.startswith("no update on") and home()
           and not offered(3), f"log={line}")


def release_key():
    use_network("unmetered")
    install(release_apk)
    start()
    line = wait_log(r"(downloaded|leaves) update[^\n]*", 90)
    record("release-key-refuses-test-key", line is not None and "its signature is not valid" in line and home()
           and not offered(3), f"log={line}")


def metered():
    use_network("metered")
    try:
        install(apk)
        start()
        line = wait_log(r"(waits for an unmetered network|downloaded update|leaves update)[^\n]*")
        record("waits-on-metered-network", line is not None and line.startswith("waits"),
               f"network={network()}; log={line}")
    finally:
        use_network("unmetered")


def offer_and_leave_early():
    fresh()
    line = wait_log(r"downloaded update[^\n]*", 90)
    home()
    record("offered-on-home", line is not None and offered(), f"log={line}")
    lines = about()
    record("offered-in-about", on_apk(lines) and "Update ready" in lines, f"still runs the APK; texts={lines}")
    home()
    before, after = restart_into_update()
    first = wait_log(r"starts update[^\n]*", 30)
    # The user is gone again before the update can show that it works, and Android ends the app.
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    time.sleep(2)
    settled = re.search(r"keeps update", log())
    adb("shell", "am", "force-stop", package)
    clear_log()
    launch()
    second = wait_log(r"(starts|drops) update[^\n]*", 30)
    kept = wait_log(r"keeps update[^\n]*", 60)
    record("left-early-keeps-update", before != after and first and settled is None and second
           and "left=1" in second and kept and home(), f"pid {before} -> {after}; log={first}; {second}; {kept}")


def update_in_use():
    with_update()
    lines = about()
    record("update-in-about", CHANGED in lines and "Installed app" in lines, f"texts={lines}")
    record("draft-kept", draft_is_there(), f"looked for {DRAFT!r} after installs, updates and restarts")
    start()
    started = wait_log(r"starts update[^\n]*", 30)
    kept = wait_log(r"keeps update[^\n]*", 60)
    record("update-stays", started and kept and home(), f"after a cold start: {started}; {kept}")


def restart_held():
    """An answer typed for the agent's question is only in memory, so Restart waits for it."""
    fresh()
    if wait_log(r"downloaded update", 90) is None or not home() or not offered(40):
        raise RuntimeError(f"no update offered; log={log()[-600:]}")
    open_thread(QUESTION)
    need(r"Which banner should the fixture page show", 30)
    tap(editors()[0])
    time.sleep(1)
    adb("shell", "input", "text", "keep")
    typed = wait_for(r"^keep$", 10) is not None
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    home()
    time.sleep(1)
    held = find(r"^Update ready$") is None
    record("restart-held-for-answer", typed and held, f"answer typed={typed}; notice hidden={held}")
    open_thread(QUESTION)
    tap(need(r"^keep$", 20))
    for key in ["KEYCODE_MOVE_END"] + ["KEYCODE_DEL"] * 6:
        adb("shell", "input", "keyevent", key)
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    home()
    record("restart-back-without-answer", offered(10), "the answer was deleted again")


def two_crashes():
    with_update()
    seen = []
    for _ in range(2):
        start()
        # Both crashes come after the app is up and the update has confirmed this start.
        seen.append(wait_log(r"keeps update[^\n]*", 60))
        adb("shell", "am", "crash", package, check=False)
        time.sleep(3)
    clear_log()
    launch()
    dropped = wait_log(r"drops update[^\n]*", 30)
    lines = about()
    record("two-crashes-fall-back", all(seen) and dropped is not None and on_apk(lines),
           f"starts={seen}; log={dropped}; texts={lines}")


def new_apk():
    # An install changes the install time also for the same file, which is what a new APK does.
    with_update()
    install(apk)
    clear_log()
    launch()
    asked = wait_log(r"downloaded update[^\n]*", 90)
    started = re.search(r"starts update[^\n]*", log())
    lines = about()
    record("new-apk-drops-update", asked and started is None and on_apk(lines),
           f"first start after the install: starts={started}; {asked}; texts={lines}")


def refused(name, reason):
    publish(name)
    fresh()
    line = wait_log(r"(downloaded|leaves) update[^\n]*", 90)
    record(f"{name}-refused", line is not None and reason in line and home() and not offered(3), f"log={line}")


def broken(name, reason):
    publish(name)
    fresh()
    line = wait_log(r"downloaded update[^\n]*", 90)
    home()
    shown = offered()
    restart_into_update()
    if name == "hangs":
        time.sleep(8)
        record("hangs-blank", pid() != "" and find(re.escape(THREAD)) is None, "the broken update shows nothing")
    dropped = wait_log(r"drops update[^\n]*" + reason + r"[^\n]*", 60)
    back = wait_for(re.escape(THREAD), 60) is not None
    record(f"{name}-falls-back", line and shown and dropped and back, f"offered={shown}; log={line}; {dropped}")
    lines = about()
    record(f"{name}-runs-apk", on_apk(lines), f"texts={lines}")
    start()
    again = wait_log(r"(leaves|downloaded|starts) update[^\n]*", 60)
    record(f"{name}-not-tried-again", again is not None and "it failed before" in again and home(), f"log={again}")


# Expo serves only the newest update, so everything about the good one comes before the next one.
scenarios = [
    ("pairing", pairing),
    ("other-runtime", other_runtime),
    ("publish-good", lambda: publish("good")),
    ("release-key", release_key),
    ("metered", metered),
    ("leave-early", offer_and_leave_early),
    ("update-in-use", update_in_use),
    ("restart-held", restart_held),
    ("two-crashes", two_crashes),
    ("new-apk", new_apk),
    ("unsigned", lambda: refused("unsigned", "it has no signature")),
    ("forged", lambda: refused("forged", "its signature is not valid")),
    ("throws", lambda: broken("throws", "it threw while starting")),
    ("hangs", lambda: broken("hangs", "it did not show the app")),
]
for title, scenario in scenarios:
    try:
        scenario()
    except Exception as error:  # The later scenarios start from their own install.
        record(f"{title}-stopped", False, repr(error))
clear_log()
sys.exit(0 if all(result["passed"] for result in results) else 1)
