#!/usr/bin/env bash
# Publish a single-file branch after all signed assets are public. A normal
# fast-forward push rejects a concurrent writer without replacing their work.
set -euo pipefail
ref=refs/heads/desktop-beta
manifest=release-assets/latest.json
case "${1:-}" in
  --check) version=$VERSION ;;
  --publish)
    version=$(jq -er .version "$manifest")
    jq -e --arg prefix "https://github.com/coderredlab/RedTerm/releases/download/v$version/" '
      .platforms as $p |
      ($p | keys) == ["darwin-aarch64", "darwin-x86_64", "linux-x86_64", "linux-x86_64-deb", "windows-x86_64"] and
      all($p[]; (.url | startswith($prefix)) and (.signature | type == "string" and length > 0))
    ' "$manifest" >/dev/null
    ;;
  *) exit 1 ;;
esac
[[ "$GITHUB_REF_NAME" == "v$version" && "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-beta\.[1-9][0-9]*$ ]]
parents=()
existing=$(git ls-remote --refs origin "$ref")
if [[ -n "$existing" ]]; then
  git fetch --no-tags origin "$ref"
  previous=$(git rev-parse FETCH_HEAD)
  [[ "$(git ls-tree --name-only "$previous")" == "latest.json" ]]
  if [[ "$1" == --publish ]] && git show "$previous:latest.json" | cmp -s - "$manifest"; then exit 0; fi
  previous_version=$(git show "$previous:latest.json" | jq -er .version)
  bun scripts/desktop-release.ts advance "$previous_version"
  parents=(-p "$previous")
fi
[[ "$1" == --publish ]] || exit 0
blob=$(git hash-object -w "$manifest")
tree=$(printf '100644 blob %s\tlatest.json\n' "$blob" | git mktree)
commit=$(git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit-tree "$tree" "${parents[@]}" -m "Update desktop beta feed to $version")
git push origin "$commit:$ref"
