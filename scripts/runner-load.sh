#!/bin/sh
# Prints how loaded the runner is, so a slow shard can be told from a slow test (#2064): the CPU count, the load
# averages, and how long tasks waited for a CPU or for memory (the kernel's pressure totals are in microseconds).
echo "cpus: $(nproc)"
cat /proc/loadavg
for kind in cpu memory io; do
  echo "$kind pressure:"
  cat "/proc/pressure/$kind" 2>/dev/null || echo "  not reported by this runner"
done
