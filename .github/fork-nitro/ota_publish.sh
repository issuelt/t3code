#!/usr/bin/env bash
# Publishes one test update once ota_proof.py asks for it.
# Usage: ota_publish.sh <name> <bundle> <runtime version> <builds above the APK> [none | forged]
set -euo pipefail
ota="$RUNNER_TEMP/ota"
trap 'touch "$ota/failed"' ERR
timeout 20m sh -c "until test -e '$ota/want-$1' || test -e '$ota/done'; do sleep 2; done"
if [ ! -e "$ota/want-$1" ]; then
  echo "The app never got this far."
  exit 0
fi
code=$((CODE + $4))
OTA_SIGNING_KEY="$(cat ota-proof/test-key.pem)" node .github/fork/publish-ota.cjs bundle \
  "$ota/$2.js" nitro-ota-test "$3" "0.0.0-ota.$code" "$code" "${5:-}" | tee -a "$ota/groups"
touch "$ota/have-$1"
