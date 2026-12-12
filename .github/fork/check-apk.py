import struct
import sys
import zipfile


machines = {"arm64-v8a": 183, "x86_64": 62}
required = {
    "libappmodules.so",
    "libc++_shared.so",
    "libexpo-updates.so",
    "libghostty-vt.so",
    "libhermesvm.so",
    "libreactnative.so",
    "libt3highlights.so",
    "libt3terminal.so",
}
libraries = {abi: set() for abi in machines}
with zipfile.ZipFile(sys.argv[1]) as apk:
    for entry in apk.infolist():
        if entry.is_dir() or not entry.filename.startswith("lib/"):
            continue
        _, abi, name = entry.filename.split("/")
        if abi not in machines or not name.endswith(".so") or name in libraries[abi]:
            raise SystemExit(f"Unexpected native entry: {entry.filename}")
        with apk.open(entry) as library:
            header = library.read(64)
        if len(header) != 64 or not header.startswith(b"\x7fELF\x02\x01\x01"):
            raise SystemExit(f"Invalid 64-bit ELF header: {entry.filename}")
        if struct.unpack_from("<HH", header, 16) != (3, machines[abi]):
            raise SystemExit(f"Wrong library type or architecture: {entry.filename}")
        libraries[abi].add(name)

expected = required.union(*libraries.values())
for abi, names in libraries.items():
    if missing := expected - names:
        raise SystemExit(f"Missing {abi} libraries: {sorted(missing)}")
    print(f"Verified {len(names)} native libraries for {abi}")
