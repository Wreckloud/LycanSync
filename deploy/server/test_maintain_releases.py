import importlib.util
import json
import hashlib
import shutil
import tempfile
import unittest
import sys
import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('maintain_releases', Path(__file__).parent / 'maintenance/maintain-releases.py')
maintenance = importlib.util.module_from_spec(spec)
spec.loader.exec_module(maintenance)


class ReleaseMaintenanceTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.downloads = self.root / 'downloads'
        self.downloads.mkdir()
        (self.root / '.env').write_text('private configuration')
        for version in ['0.3.8', '0.3.9', '0.3.10']:
            manifest = f'version: {version}\n'.encode()
            entries = []
            for suffix in ['windows-x64-setup.exe', 'windows-x64-setup.exe.blockmap',
                           'obs-source.tar.gz', 'THIRD-PARTY-NOTICES.txt']:
                name = f'LycanSync-{version}-{suffix}'
                content = f'{version}-{suffix}'.encode()
                (self.downloads / name).write_bytes(content)
                entries.append({'name': name, 'bytes': len(content), 'sha256': hashlib.sha256(content).hexdigest()})
            entries.append({'name': 'latest.yml', 'bytes': len(manifest), 'sha256': hashlib.sha256(manifest).hexdigest()})
            (self.downloads / f'LycanSync-{version}-release.json').write_text(json.dumps({'version': version, 'files': entries}))
        (self.downloads / 'latest.yml').write_bytes(manifest)
        for suffix in ['.exe', '.exe.blockmap']:
            shutil.copyfile(self.downloads / f'LycanSync-0.3.10-windows-x64-setup{suffix}', self.downloads / f'LycanSync-setup{suffix}')
        self.stage = self.root / 'incoming-client-0.3.8-test'
        self.stage.mkdir()
        for file in self.downloads.glob('LycanSync-0.3.8-*'):
            shutil.copyfile(file, self.stage / file.name)

    def test_preview_then_cleanup_keeps_only_current_release_and_recent_reports(self):
        reports = self.root / 'maintenance'
        reports.mkdir()
        old = reports / 'old.log'
        old.write_text('old test log')
        os.utime(old, (time.time() - 4 * 86400, time.time() - 4 * 86400))
        recent = reports / 'recent.json'
        recent.write_text('{}')
        for name in ['settings.json', 'notes.txt', 'release-cleanup-20260101T000000Z.json',
                     'release-cleanup-20260101T000000000123Z.json']:
            file = reports / name
            file.write_text('{}')
            os.utime(file, (time.time() - 4 * 86400, time.time() - 4 * 86400))
        preview, plan = maintenance.maintain(self.root)
        self.assertFalse(preview['applied'])
        self.assertEqual(preview['moves'], [{'from': self.stage.name, 'to': 'incoming/legacy/' + self.stage.name}])
        self.assertTrue((self.stage / 'LycanSync-0.3.8-obs-source.tar.gz').exists())
        self.assertTrue(plan)
        result, _ = maintenance.maintain(self.root, True)
        self.assertTrue(result['applied'])
        self.assertEqual(result['moves'], preview['moves'])
        self.assertEqual(result['keepInstallers'], ['0.3.10'])
        self.assertFalse((self.downloads / 'LycanSync-0.3.8-windows-x64-setup.exe').exists())
        for version in ['0.3.8', '0.3.9']:
            self.assertEqual(list(self.downloads.glob(f'LycanSync-{version}-*')), [])
        for suffix in ['windows-x64-setup.exe', 'windows-x64-setup.exe.blockmap', 'obs-source.tar.gz', 'THIRD-PARTY-NOTICES.txt', 'release.json']:
            self.assertTrue((self.downloads / f'LycanSync-0.3.10-{suffix}').exists())
        self.assertFalse(old.exists())
        self.assertTrue(recent.exists())
        self.assertTrue((reports / 'settings.json').exists())
        self.assertTrue((reports / 'notes.txt').exists())
        self.assertFalse((reports / 'release-cleanup-20260101T000000Z.json').exists())
        self.assertFalse((reports / 'release-cleanup-20260101T000000000123Z.json').exists())
        self.assertEqual((self.root / '.env').read_text(), 'private configuration')
        self.assertTrue((self.root / 'incoming/legacy' / self.stage.name).is_dir())
        second, _ = maintenance.maintain(self.root, True)
        self.assertEqual(second['removeFiles'], 0)

    def test_conflicting_staging_names_stop_preview_and_apply_before_deletion(self):
        other = self.downloads / self.stage.name
        other.mkdir()
        for apply in [False, True]:
            with self.subTest(apply=apply):
                with self.assertRaisesRegex(ValueError, '冲突'):
                    maintenance.maintain(self.root, apply)
                self.assertTrue((self.downloads / 'LycanSync-0.3.8-windows-x64-setup.exe').exists())
                self.assertTrue(self.stage.is_dir())
                self.assertTrue(other.is_dir())
                self.assertFalse((self.root / 'maintenance').exists())

    def test_existing_legacy_target_stops_before_deletion(self):
        (self.root / 'incoming/legacy' / self.stage.name).mkdir(parents=True)
        with self.assertRaisesRegex(ValueError, '冲突'):
            maintenance.maintain(self.root, True)
        self.assertTrue((self.stage / 'LycanSync-0.3.8-obs-source.tar.gz').is_file())

    def test_two_uploads_for_one_release_stop_before_deletion(self):
        incoming = self.root / 'incoming'
        incoming.mkdir()
        (incoming / 'client-0.3.9-abc').mkdir()
        (incoming / '0.3.9').mkdir()
        with self.assertRaisesRegex(ValueError, '冲突'):
            maintenance.maintain(self.root, True)
        self.assertTrue((self.downloads / 'LycanSync-0.3.9-windows-x64-setup.exe').is_file())

    def test_preview_covers_release_and_backup_moves_without_replacing_existing_versions(self):
        incoming = self.root / 'incoming'
        incoming.mkdir()
        (incoming / 'client-0.3.9-abc').mkdir()
        (incoming / '0.3.8').mkdir()
        (self.root / 'releases/0.3.8').mkdir(parents=True)
        (self.root / 'download-backups').mkdir()
        jar = 'api-before-entry-ui-20261011.jar'
        (self.root / jar).write_bytes(b'old')
        preview, _ = maintenance.maintain(self.root)
        self.assertEqual({row['to'] for row in preview['moves']}, {
            'incoming/legacy/' + self.stage.name, 'releases/0.3.9', 'backups/client-legacy', 'backups/' + jar})
        result, _ = maintenance.maintain(self.root, True)
        self.assertEqual(preview['moves'], result['moves'])
        self.assertTrue((incoming / '0.3.8').is_dir())
        for row in preview['moves']:
            self.assertFalse((self.root / row['from']).exists())
            self.assertTrue((self.root / row['to']).exists())

    def test_failed_move_never_reports_completed_cleanup(self):
        with patch.object(Path, 'rename', side_effect=PermissionError('busy')):
            with self.assertRaises(PermissionError):
                maintenance.maintain(self.root, True)
        report, = (self.root / 'maintenance').glob('release-cleanup-*.json')
        summary = json.loads(report.read_text())['summary']
        self.assertFalse(summary['applied'])
        self.assertEqual(summary['status'], 'incomplete')

    def test_mismatched_staging_copy_is_preserved(self):
        file = self.stage / 'LycanSync-0.3.8-obs-source.tar.gz'
        file.write_bytes(b'different source')
        maintenance.maintain(self.root, True)
        retained = self.root / 'incoming/legacy' / self.stage.name / file.name
        self.assertEqual(retained.read_bytes(), b'different source')

    def test_damaged_current_release_stops_before_any_deletion(self):
        for name in ('LycanSync-0.3.10-windows-x64-setup.exe', 'latest.yml', 'LycanSync-setup.exe'):
            with self.subTest(name=name):
                file = self.downloads / name
                original = file.read_bytes()
                file.write_bytes(original + b'# corrupt\n')
                with self.assertRaises(ValueError):
                    maintenance.maintain(self.root, True)
                self.assertTrue((self.downloads / 'LycanSync-0.3.8-windows-x64-setup.exe').exists())
                self.assertTrue(self.stage.exists())
                file.write_bytes(original)

    def test_repeated_cleanup_in_same_second_preserves_first_report(self):
        class Clock:
            calls = 0

            @classmethod
            def now(cls, tz):
                cls.calls += 1
                return datetime(2026, 11, 16, tzinfo=timezone.utc) + timedelta(microseconds=cls.calls)

        with patch.object(maintenance, 'datetime', Clock):
            first, _ = maintenance.maintain(self.root, True)
            first_report = self.root / first['report']
            original = first_report.read_bytes()
            second, _ = maintenance.maintain(self.root, True)
        self.assertEqual(second['removeFiles'], 0)
        self.assertEqual(first_report.read_bytes(), original)
        self.assertNotEqual(first['report'], second['report'])

    def test_existing_report_stops_cleanup_before_deleting_files(self):
        with patch.object(maintenance, 'datetime') as clock:
            clock.now.return_value = datetime(2026, 11, 16, tzinfo=timezone.utc)
            first, _ = maintenance.maintain(self.root, True)
            first_report = self.root / first['report']
            original = first_report.read_bytes()
            retired = self.downloads / 'LycanSync-0.3.9-windows-x64-setup.exe'
            retired.write_bytes(b'reintroduced old installer')
            with self.assertRaises(FileExistsError):
                maintenance.maintain(self.root, True)
        self.assertEqual(first_report.read_bytes(), original)
        self.assertEqual(retired.read_bytes(), b'reintroduced old installer')


if __name__ == '__main__':
    unittest.main()
