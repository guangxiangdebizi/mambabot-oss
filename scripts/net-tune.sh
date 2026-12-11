#!/bin/bash
# Faster for people far away: lets this machine send with BBR instead of CUBIC.
#
# CUBIC takes every lost packet for congestion. On a long line that always loses some (across the
# Pacific, say) it ends up with two or three packets under way and tens of KB a second, however
# much the line could carry. BBR goes by the bandwidth and round trip it measures instead.
#
#   sudo scripts/net-tune.sh status    what is in use, and how the open connections are doing
#   sudo scripts/net-tune.sh apply     BBR from now on, also after a reboot
#   sudo scripts/net-tune.sh revert    back to what it was
#
# This is a setting of the whole machine: it changes how every service on it sends, for
# connections made from then on. Nothing is restarted and no open connection is touched.
set -euo pipefail

KEY=net.ipv4.tcp_congestion_control
SYSCTL=/etc/sysctl.d/99-z-mambabot-bbr.conf
MODULE=/etc/modules-load.d/mambabot-bbr.conf

case "${1:-status}" in
  status)
    sysctl "$KEY" net.ipv4.tcp_available_congestion_control
    [ -f "$SYSCTL" ] && echo "set by $SYSCTL"
    ss -tniH state established | awk '/cwnd:/ { n++; split($0, a, "cwnd:"); split(a[2], c, " "); w[n] = c[1] + 0 }
      END { printf "%d open connections", n; if (n) { for (i = 1; i <= n; i++) if (w[i] <= 4) small++; printf ", %d of them with 4 packets or fewer under way", small }; print "" }'
    ;;
  apply)
    before=$(sysctl -n "$KEY")
    if [ "$before" = bbr ]; then echo "already in use"; exit 0; fi
    modprobe tcp_bbr
    grep -qw bbr /proc/sys/net/ipv4/tcp_available_congestion_control
    echo tcp_bbr > "$MODULE"
    printf '# MambaBot scripts/net-tune.sh; before: %s\n%s = bbr\n' "$before" "$KEY" > "$SYSCTL"
    sysctl -q -p "$SYSCTL"
    echo "$KEY: $before -> $(sysctl -n "$KEY")"
    ;;
  revert)
    before=$(sed -n 's/^# .*before: //p' "$SYSCTL" 2>/dev/null || true)
    rm -f "$SYSCTL" "$MODULE"
    sysctl -q -w "$KEY=${before:-cubic}"
    echo "$KEY: $(sysctl -n "$KEY")"
    ;;
  *) sed -n '2,12p' "$0"; exit 2 ;;
esac
