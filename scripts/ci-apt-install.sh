#!/bin/sh
# Installs Ubuntu packages on a CI runner: sh scripts/ci-apt-install.sh <package>...
# The download, which a slow mirror can stretch, is its own step: what it fetched is kept in the directory named by
# PUNCHLIST_APT_CACHE (when set) so a later run, whose CI cache restores that directory, skips the mirror. The install
# then runs from local files. PUNCHLIST_APT_ARCHIVES names the package archive (the tests point it elsewhere). Bound
# all three attempts to under 23 minutes, including recovery and the grace period before SIGKILL.
set -u
archives=${PUNCHLIST_APT_ARCHIVES:-/var/cache/apt/archives}
cache=${PUNCHLIST_APT_CACHE:-}

# Copies the packages one directory holds into another, keeping any the other already has.
copy_packages() {
  [ -d "$1" ] || return 0
  for file in "$1"/*.deb; do
    [ -e "$file" ] || continue
    # -n has no coreutils version floor; a failed copy fails the step (#1710)
    sudo cp -n "$file" "$2"/ || return 1
  done
}

restore_cache() {
  [ -n "$cache" ] || return 0
  copy_packages "$cache" "$archives"
}

# Only a finished download is kept, so the cache never holds a half-fetched file.
save_cache() {
  [ -n "$cache" ] || return 0
  mkdir -p "$cache" &&
    copy_packages "$archives" "$cache" &&
    sudo chown -R "$(id -u):$(id -g)" "$cache"
}

for try in 1 2 3; do
  # restored after the update: an image that clears the archive when it updates must not clear what was restored
  if sudo timeout -k 10 60 apt-get update \
    && restore_cache \
    && sudo timeout -k 10 180 apt-get install -y --no-install-recommends --download-only "$@" \
    && save_cache \
    && sudo timeout -k 10 120 apt-get install -y --no-install-recommends "$@"; then
    exit 0
  fi
  echo "apt-get try $try failed or stalled"
  # an install cut off part way leaves dpkg half done, and the next try would stop on that
  if [ "$try" -lt 3 ]; then
    sudo timeout -k 10 60 dpkg --configure -a
  fi
done
exit 1
