"""用临时发布目录验证下载入口，不启动 Docker。"""

import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from install import confirm_device, owner_login, prepare_downloads, transfer_owner, wait_for_api


class OwnerLoginTest(unittest.TestCase):
    @patch("install.sys.stdout.isatty", return_value=False)
    @patch("install.subprocess.check_output")
    def test_no_link_in_redirected_output(self, read, tty):
        with self.assertRaisesRegex(SystemExit, "交互终端"):
            owner_login(["docker", "compose"])
        read.assert_not_called()

    @patch("install.sys.stdout.isatty", return_value=True)
    @patch("install.subprocess.check_output", return_value="https://voice.example.com/\n")
    @patch("install.subprocess.run")
    @patch("builtins.print")
    def test_only_digest_reaches_database_and_only_after_success_print_link(self, output, run, read, tty):
        compose = ["docker", "compose"]
        run.side_effect = subprocess.CalledProcessError(1, "psql")
        with self.assertRaises(subprocess.CalledProcessError):
            owner_login(compose)
        output.assert_not_called()
        run.side_effect = None
        owner_login(compose)
        self.assertEqual(read.call_args.args[0], compose + ["exec", "-T", "api", "printenv", "ACCOUNT_PUBLIC_URL"])
        link = output.call_args.args[0]
        self.assertRegex(link, r"^https://voice\.example\.com/join#token=[a-zA-Z0-9_-]{43}$")
        token = link.split("#token=")[1]
        self.assertNotIn(token, str(run.call_args))
        self.assertIn(hashlib.sha256(token.encode()).hexdigest(), run.call_args.kwargs["input"].decode())
        self.assertTrue(run.call_args.kwargs["check"])
        self.assertIn("ON_ERROR_STOP=1", run.call_args.args[0])

    @patch("install.sys.stdout.isatty", return_value=True)
    @patch("install.subprocess.check_output", return_value="http://example.com")
    @patch("install.subprocess.run")
    def test_invalid_origin_does_not_replace_existing_link(self, run, read, tty):
        with self.assertRaisesRegex(SystemExit, "HTTPS"):
            owner_login(["docker", "compose"])
        run.assert_not_called()


@patch("install.sys.stdin.isatty", return_value=True)
@patch("install.sys.stdout.isatty", return_value=True)
@patch("install.subprocess.check_output")
@patch("install.subprocess.run")
class TransferOwnerTest(unittest.TestCase):
    target = "9b58caf0-e33a-4c46-b9bb-9a1c194fbec3"

    def test_invalid_target_or_missing_member_never_writes(self, run, read, *_):
        with self.assertRaisesRegex(SystemExit, "ID 无效"):
            transfer_owner([], "invalid")
        read.assert_not_called()
        read.return_value = b""
        with self.assertRaisesRegex(SystemExit, "接任成员"):
            transfer_owner([], self.target)
        run.assert_not_called()

    @patch("builtins.print")
    @patch("builtins.input", side_effect=["", "yes"])
    def test_only_confirmed_transfer_writes_for_the_reviewed_member(self, prompt, output, run, read, *_):
        owner = "d2419549-dd55-4b37-8181-b12b61cb6baa"
        read.return_value = '{"owner":"%s","nickname":"小狼\\n朋友"}' % owner
        transfer_owner([], self.target)
        run.assert_not_called()
        output.assert_any_call(f"接任成员：'小狼\\n朋友'  账号 ID：{self.target}")
        transfer_owner([], self.target)
        run.assert_called_once()
        sql = run.call_args.kwargs["input"].decode()
        self.assertIn(owner, sql)
        self.assertIn(self.target, sql)
        self.assertNotIn("小狼", sql)
        self.assertIn("FOR UPDATE", sql)
        self.assertIn("transfer_expires_at <= now()", sql)
        self.assertTrue(run.call_args.kwargs["check"])


class ApiReadinessTest(unittest.TestCase):
    healthy = subprocess.CompletedProcess([], 0, b'{"status":"UP"}')
    uninitialized = subprocess.CompletedProcess([], 0, b'{"initialized":false}')

    @patch("install.time.sleep")
    @patch("install.subprocess.run")
    def test_new_server_waits_for_activation_file(self, run, sleep):
        run.side_effect = [
            self.healthy, self.uninitialized, subprocess.CompletedProcess([], 1),
            self.healthy, self.uninitialized, subprocess.CompletedProcess([], 0),
        ]
        self.assertIs(wait_for_api(["docker", "compose"]), False)
        sleep.assert_called_once_with(2)
        self.assertEqual(run.call_args.args[0][-4:], ["api", "test", "-s", "/var/bootstrap/admin-activation.txt"])

    @patch("install.time.sleep")
    @patch("install.subprocess.run")
    def test_retry_bad_responses_then_skip_file_for_existing_owner(self, run, sleep):
        run.side_effect = [
            subprocess.TimeoutExpired("docker", 5),
            subprocess.CompletedProcess([], 0, b"not JSON"),
            subprocess.CompletedProcess([], 0, b"[]"),
            self.healthy, subprocess.CompletedProcess([], 0, b'{"initialized":"false"}'),
            self.healthy, subprocess.CompletedProcess([], 0, b'{"initialized":true}'),
        ]
        self.assertIs(wait_for_api(["docker", "compose"]), True)
        self.assertEqual(sleep.call_count, 4)
        self.assertTrue(run.call_args.args[0][-1].endswith("/api/system/initialization"))

    @patch("install.time.sleep")
    @patch("install.time.monotonic", side_effect=[0, 119, 119, 120, 120])
    @patch("install.subprocess.run")
    def test_last_check_uses_remaining_time_and_reports_reason(self, run, clock, sleep):
        run.side_effect = subprocess.TimeoutExpired("docker", 1)
        with self.assertRaisesRegex(SystemExit, "检查命令超时"):
            wait_for_api(["docker", "compose"])
        self.assertEqual(run.call_args.kwargs["timeout"], 1)
        sleep.assert_called_once_with(0)


class ConfirmDeviceTest(unittest.TestCase):
    pairing = "8c9cd143-fb34-4165-923d-436ca44201dd"
    session = "52c9eab4-d803-48fe-b495-64496bcec69d"
    preview = b'{"owner":"Owner","current":"Desk","device":"Phone","check":"0123"}'

    @patch("install.sys.stdin.isatty", return_value=False)
    @patch("install.subprocess.check_output")
    def test_non_interactive_terminal_cannot_confirm(self, query, tty):
        with self.assertRaisesRegex(SystemExit, "交互终端"):
            confirm_device([], self.pairing, self.session)
        query.assert_not_called()

    @patch("install.sys.stdout.isatty", return_value=True)
    @patch("install.sys.stdin.isatty", return_value=True)
    @patch("install.subprocess.check_output")
    @patch("builtins.input", return_value="yes")
    @patch("builtins.print")
    def test_confirm_only_after_checking_ids_and_live_application(self, output, answer, query, stdin, stdout):
        with self.assertRaisesRegex(SystemExit, "ID 无效"):
            confirm_device([], self.pairing, self.session + ";")
        query.assert_not_called()
        query.return_value = b""
        with self.assertRaisesRegex(SystemExit, "未找到"):
            confirm_device([], self.pairing, self.session)
        answer.assert_not_called()
        query.side_effect = [self.preview, b"", self.preview, b"1"]
        with self.assertRaisesRegex(SystemExit, "已失效"):
            confirm_device([], self.pairing, self.session)
        confirm_device([], self.pairing, self.session)
        sql = query.call_args.kwargs["input"].decode()
        self.assertIn(self.pairing, sql)
        self.assertIn(self.session, sql)
        self.assertIn("approved_session_id IS NULL", sql)
        self.assertNotIn("token_hash", sql)
        output.assert_any_call("新设备：'Phone'  核对码：0123")
        output.assert_called_with("终端已确认。请回到原设备点击「允许登录」。")

    @patch("install.sys.stdout.isatty", return_value=True)
    @patch("install.sys.stdin.isatty", return_value=True)
    @patch("install.subprocess.check_output", return_value=preview)
    @patch("builtins.input", return_value="no")
    @patch("builtins.print")
    def test_cancel_performs_no_update(self, output, answer, query, stdin, stdout):
        confirm_device([], self.pairing, self.session)
        query.assert_called_once()
        output.assert_called_with("已取消，未确认配对。")


class DownloadLinksTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.directory = Path(folder.name)
        self.manifest = self.directory / "latest.yml"
        self.alias = self.directory / "LycanSync-setup.exe"
        self.blockmap = self.directory / "LycanSync-setup.exe.blockmap"

    def select(self, version):
        name = f"LycanSync-{version}-windows-x64-setup.exe"
        self.manifest.write_text(f"version: {version}\npath: {name}\n")
        for suffix in ("", ".blockmap"):
            path = self.directory / (name + suffix)
            if not path.exists():
                path.write_text(version + suffix)
        return self.directory / name

    def test_first_install_repeat_upgrade_and_rollback(self):
        self.alias.write_text("legacy copy")
        for version in ("1.0.0", "1.0.0", "1.0.1-beta.1", "1.0.0"):
            installer = self.select(version)
            prepare_downloads(self.directory)
            self.assertTrue(self.alias.samefile(installer))
            self.assertTrue(self.blockmap.samefile(str(installer) + ".blockmap"))
            self.assertEqual(self.alias.read_text(), version)
            self.assertEqual(self.blockmap.read_text(), version + ".blockmap")

    def test_bad_manifest_missing_blockmap_or_link_failure_preserves_old_links(self):
        old = self.select("1.0.0")
        prepare_downloads(self.directory)
        new = self.select("1.0.1")
        before = set(self.directory.iterdir())
        link = os.link

        def fail_second(source, target):
            if source.name.endswith(".blockmap"):
                raise OSError("link failed")
            link(source, target)

        with patch("install.os.link", fail_second), self.assertRaises(OSError):
            prepare_downloads(self.directory)
        self.assertEqual(set(self.directory.iterdir()), before)
        Path(str(new) + ".blockmap").unlink()
        with self.assertRaises(ValueError):
            prepare_downloads(self.directory)
        self.manifest.write_text(f"version: 1.0.1\npath: {old.name}\n")
        with self.assertRaises(ValueError):
            prepare_downloads(self.directory)
        self.assertTrue(self.alias.samefile(old))
        self.assertTrue(self.blockmap.samefile(str(old) + ".blockmap"))
