#!/usr/bin/env bash
# Usage:
#   release-assets.sh check <version> <asset-names-file> <sums-file>
#     Fails, listing each gap, unless the nightly has every platform's CLI archive (also listed in
#     SHA256SUMS, which servers verify against), every desktop update feed and one Android app.
#   release-assets.sh add <tag> <dir>
#     Uploads <dir>'s files to the release and merges their lines into its SHA256SUMS. A draft is
#     published once complete; a published release that is still incomplete fails.
# add needs GH_TOKEN and GITHUB_REPOSITORY.
set -euo pipefail

# Keep in sync with the platforms fork-release.yml and fork-release-linux.yml build.
missing() {
  local version="$1" names="$2" sums="$3" asset
  for asset in "t3-$version-darwin-arm64.tar.gz" "t3-$version-linux-arm64.tar.gz" \
    "t3-$version-linux-x64.tar.gz" "t3-$version-win32-x64.zip"; do
    if ! grep -qxF "$asset" "$names" ||
      ! awk -v f="$asset" '{ sub(/^\*/, "", $2) } $2 == f { found = 1 } END { exit !found }' "$sums"; then
      echo "$asset"
    fi
  done
  for asset in nightly-mac.yml nightly-linux.yml nightly.yml; do
    grep -qxF "$asset" "$names" || echo "$asset"
  done
  # Obtainium asks the phone's owner to choose when a release holds a second APK.
  if [ "$(grep '\.apk$' "$names")" != "T3-Code-$version-android.apk" ]; then
    echo "T3-Code-$version-android.apk as the only APK"
  fi
}

check() {
  local gaps
  gaps="$(missing "$@")"
  [ -z "$gaps" ] && return
  echo "::error::t3@$1 is missing:"$'\n'"$gaps" >&2
  return 1
}

add() {
  local tag="$1" dir="$2" repo="$GITHUB_REPOSITORY" work gaps
  work="$(mktemp -d)"
  # Start empty only when the release has no SHA256SUMS; a failed download must not drop other lines.
  if gh release view "$tag" --repo "$repo" --json assets --jq '.assets[].name' | grep -qxF SHA256SUMS; then
    gh release download "$tag" --repo "$repo" --pattern SHA256SUMS --dir "$work"
  else
    : >"$work/SHA256SUMS"
  fi
  (cd "$dir" && sha256sum ./*) | sed 's#  \./#  #' >"$work/new-sums"
  # Keep every other file's line and replace the lines of the files uploaded here.
  awk 'NR == FNR { replaced[$2] = 1; next } !($2 in replaced)' "$work/new-sums" "$work/SHA256SUMS" >"$dir/SHA256SUMS"
  cat "$work/new-sums" >>"$dir/SHA256SUMS"
  cat "$dir/SHA256SUMS"
  gh release upload "$tag" "$dir"/* --repo "$repo" --clobber

  gh release view "$tag" --repo "$repo" --json assets --jq '.assets[].name' >"$work/names"
  gaps="$(missing "${tag#v}" "$work/names" "$dir/SHA256SUMS")"
  if [ "$(gh release view "$tag" --repo "$repo" --json isDraft --jq .isDraft)" != true ]; then
    check "${tag#v}" "$work/names" "$dir/SHA256SUMS"
  elif [ -z "$gaps" ]; then
    gh release edit "$tag" --repo "$repo" --draft=false
    echo "Published $tag."
  else
    echo "$tag stays a draft until it has:"$'\n'"$gaps"
  fi
}

case "${1:-}" in
  check) shift && check "$@" ;;
  add) shift && add "$@" ;;
  *)
    echo "usage: $0 check <version> <asset-names-file> <sums-file> | add <tag> <dir>" >&2
    exit 2
    ;;
esac
