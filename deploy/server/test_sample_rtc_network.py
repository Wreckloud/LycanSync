import io
import json
import runpy
import unittest
from contextlib import redirect_stdout
from pathlib import Path, PurePosixPath
from types import SimpleNamespace
from unittest.mock import patch


def collect(frames):
    sampler = runpy.run_path(str(Path(__file__).parent / "maintenance/sample-rtc-network.py"))["main"]
    second = -1
    reads = 0

    class LinuxPath(PurePosixPath):
        def read_text(self):
            nonlocal reads
            before, after, received = frames[max(0, second)]
            if self.name == "boot_id":
                return "test-boot"
            if self.name == "ifindex":
                index = before if reads == 0 else after
                reads += 1
                if index is None:
                    raise FileNotFoundError(self)
                return str(index)
            if self.name == "snmp":
                return f"Udp: InErrors RcvbufErrors SndbufErrors NoPorts\nUdp: {second} 0 0 0\n"
            if self.parent.name == "statistics":
                if received is None:
                    raise FileNotFoundError(self)
                return str(received if self.name == "rx_bytes" else 0)
            raise AssertionError(self)

        def stat(self):
            if str(self) != "/proc/25/ns/net":
                raise AssertionError(self)
            return SimpleNamespace(st_ino=123)

    def sleep(_delay):
        nonlocal second, reads
        second += 1
        reads = 0

    clock = SimpleNamespace(monotonic=lambda: max(0, second), sleep=sleep,
                            time_ns=lambda: (2000 + second * 1000) * 1_000_000)
    argv = ["sampler", "--interface", "eth0", "--livekit-pid", "25", "--seconds", str(len(frames) - 1)]
    output = io.StringIO()
    with patch.dict(sampler.__globals__, Path=LinuxPath, time=clock), patch("sys.argv", argv), redirect_stdout(output):
        sampler()
    return [json.loads(line) for line in output.getvalue().splitlines()]


class SampleRtcNetworkTests(unittest.TestCase):
    def test_replacement_between_samples_uses_new_counter_identity(self):
        samples = collect([(7, 7, 1000), (9, 9, 2_001_000), (9, 9, 3_001_000)])
        self.assertEqual([sample["hostCounterId"] for sample in samples],
                         ["test-boot:eth0:7", "test-boot:eth0:9", "test-boot:eth0:9"])
        self.assertEqual([sample["host"]["rx_bytes"] for sample in samples], [1000, 2_001_000, 3_001_000])

    def test_replacement_during_read_marks_only_host_missing(self):
        samples = collect([(7, 7, 1000), (7, 9, 2_001_000), (9, 9, 3_001_000)])
        self.assertIsNone(samples[1]["hostCounterId"])
        self.assertIsNone(samples[1]["host"])
        self.assertEqual(samples[1]["udp"]["InErrors"], 1)
        self.assertEqual(samples[2]["hostCounterId"], "test-boot:eth0:9")

    def test_missing_counter_keeps_sampling_udp_and_resumes_host(self):
        samples = collect([(7, 7, 1000), (7, None, None), (7, 7, 2000)])
        self.assertIsNone(samples[1]["hostCounterId"])
        self.assertIsNone(samples[1]["host"])
        self.assertEqual([sample["udp"]["InErrors"] for sample in samples], [0, 1, 2])
        self.assertEqual(samples[2]["host"]["rx_bytes"], 2000)


if __name__ == "__main__":
    unittest.main()
