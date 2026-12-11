"""Emit bounded, read-only Linux counters as NDJSON for scripts/rtc-timeline.cjs."""

import argparse
import json
import time
from pathlib import Path


def host_counters(nic):
    keys = ("rx_bytes", "tx_bytes", "rx_dropped", "tx_dropped", "rx_errors", "tx_errors")
    index = nic / "ifindex"
    try:
        before = int(index.read_text())
        counters = {key: int((nic / "statistics" / key).read_text()) for key in keys}
        # 同名接口可能在读取中换代，这一轮的计数不能归到任一接口。
        if before == int(index.read_text()):
            return before, counters
    except (OSError, ValueError):
        return None, None
    return None, None


def udp_counters(proc):
    rows = [line.split()[1:] for line in (proc / "net/snmp").read_text().splitlines()
            if line.startswith("Udp:")]
    counters = dict(zip(rows[0], map(int, rows[1]), strict=True))
    return {key: counters.get(key) for key in ("InErrors", "RcvbufErrors", "SndbufErrors", "NoPorts")}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--interface", required=True, help="Host egress interface, e.g. eth0")
    parser.add_argument("--livekit-pid", type=int, required=True, help="Host PID of the LiveKit process")
    parser.add_argument("--seconds", type=int, default=60)
    args = parser.parse_args()
    if not 1 <= args.seconds <= 600 or args.livekit_pid <= 1 or Path(args.interface).name != args.interface:
        parser.error("expected seconds in 1..600, a positive LiveKit PID, and an interface name")
    nic = Path("/sys/class/net") / args.interface
    proc = Path("/proc") / str(args.livekit_pid)
    boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    start = time.monotonic()
    for second in range(args.seconds + 1):
        time.sleep(max(0, start + second - time.monotonic()))
        nic_id, net = host_counters(nic)
        try:
            namespace = (proc / "ns/net").stat().st_ino
            udp = udp_counters(proc)
        except (OSError, IndexError, ValueError):
            namespace, udp = None, None
        print(json.dumps({"at": time.time_ns() // 1_000_000,
                          "hostCounterId": f"{boot}:{args.interface}:{nic_id}" if nic_id is not None else None,
                          "namespaceCounterId": f"{boot}:{namespace}" if namespace is not None else None,
                          "host": net, "udp": udp}), flush=True)


if __name__ == "__main__":
    main()
