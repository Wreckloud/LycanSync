"""用临时发布目录验证下载入口，不启动 Docker。"""

import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from install import prepare_downloads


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
