#!/usr/bin/env bash
# Publishes one test update once ota_proof.py asks for it.
# Usage: ota_publish.sh <name> <bundle> <runtime version> <builds above the APK>
set -euo pipefail
ota="$RUNNER_TEMP/ota"
timeout 20m sh -c "until test -e '$ota/want-$1' || test -e '$ota/done'; do sleep 2; done"
if [ ! -e "$ota/want-$1" ]; then
  echo "The app never got this far."
  exit 0
fi
code=$((CODE + $4))
node .github/fork/publish-ota.cjs bundle "$ota/$2.js" nitro-ota-test "$3" "0.0.0-ota.$code" "$code" | tee -a "$ota/groups"
touch "$ota/have-$1"
