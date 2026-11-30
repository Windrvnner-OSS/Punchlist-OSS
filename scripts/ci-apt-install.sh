#!/bin/sh
# Installs Ubuntu packages on a CI runner: sh scripts/ci-apt-install.sh <package>...
# Bound all three attempts to under 16 minutes, including recovery and the grace period before SIGKILL.
set -u
for try in 1 2 3; do
  if sudo timeout -k 10 60 apt-get update \
    && sudo timeout -k 10 180 apt-get install -y --no-install-recommends "$@"; then
    exit 0
  fi
  echo "apt-get try $try failed or stalled"
  # an install cut off part way leaves dpkg half done, and the next try would stop on that
  if [ "$try" -lt 3 ]; then
    sudo timeout -k 10 60 dpkg --configure -a
  fi
done
exit 1
