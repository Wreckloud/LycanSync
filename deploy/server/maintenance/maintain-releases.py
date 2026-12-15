#!/usr/bin/env python3
"""核对并清理客户端发布副本；默认只预览，不操作运行数据。"""
import argparse
import hashlib
import json
import os
import re
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path

VERSION = r'(\d+\.\d+\.\d+)'
INSTALLER = re.compile(r'LycanSync-' + VERSION + r'-windows-x64-setup\.exe$')
ARTIFACT = re.compile(r'LycanSync-' + VERSION + r'-(?:windows-x64-setup\.exe(?:\.blockmap)?|obs-source\.tar\.gz|THIRD-PARTY-NOTICES\.txt|release\.json)$')


def archive_moves(root, staging):
    incoming = root / 'incoming'
    backups = root / 'backups'
    moves = []
    targets = set()

    def schedule(source, target):
        if source.is_symlink() or target.is_symlink() or target.exists() or target in targets:
            raise ValueError(f'归档路径存在链接或命名冲突：{target.relative_to(root)}')
        targets.add(target)
        moves.append((source, target))

    for source in staging:
        schedule(source, incoming / 'legacy' / source.name)
    # 已归档的版本和备份继续保留原位，多个新来源不能争用同一目标。
    if incoming.is_dir():
        for source in sorted(incoming.iterdir()):
            match = re.fullmatch(r'(?:client-)?' + VERSION + r'(?:-[0-9a-f]+)?', source.name)
            if match and source.is_dir() and not source.is_symlink():
                target = root / 'releases' / match[1]
                if not target.exists():
                    schedule(source, target)
    if (root / 'download-backups').is_dir() and not (backups / 'client-legacy').exists():
        schedule(root / 'download-backups', backups / 'client-legacy')
    old_api = root / 'api-before-entry-ui-20261011.jar'
    if old_api.is_file() and not old_api.is_symlink() and not (backups / old_api.name).exists():
        schedule(old_api, backups / old_api.name)
    return moves


def maintain(root, apply=False):
    root = root.resolve(strict=True)
    for name in ['downloads', 'incoming', 'incoming/legacy', 'releases', 'backups', 'maintenance']:
        directory = root / name
        if directory.is_symlink() or directory.exists() and not directory.is_dir():
            raise ValueError('发布目录不能是符号链接或普通文件')
    downloads = root / 'downloads'
    if downloads.is_symlink() or not downloads.is_dir():
        raise ValueError('下载目录必须是项目内的真实目录')
    manifest = (downloads / 'latest.yml').read_bytes()
    match = re.search(rb'^version: (\d+\.\d+\.\d+)\s*$', manifest, re.M)
    if not match:
        raise ValueError('无法确认当前发布版本')
    current = match[1].decode()
    version_key = lambda value: tuple(map(int, value.split('.')))
    current_key = version_key(current)
    installers = {m[1]: p for p in downloads.iterdir() if not p.is_symlink() and p.is_file() and (m := INSTALLER.fullmatch(p.name))}
    if current not in installers:
        raise ValueError('当前版本的安装程序缺失')
    hashes = {}

    def digest(file):
        if file.is_symlink() or root not in file.resolve(strict=True).parents:
            raise ValueError('拒绝处理符号链接或项目外文件')
        stat = file.stat()
        key = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns)
        if key not in hashes:
            checksum = hashlib.sha256()
            with file.open('rb') as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                    checksum.update(chunk)
            hashes[key] = checksum.hexdigest()
        return hashes[key]

    # 删除前先确认当前版完整载荷及两个下载别名，历史版本不作为回滚材料保留。
    record = json.loads((downloads / f'LycanSync-{current}-release.json').read_text())
    expected = {f'LycanSync-{current}-{suffix}' for suffix in [
        'windows-x64-setup.exe', 'windows-x64-setup.exe.blockmap',
        'obs-source.tar.gz', 'THIRD-PARTY-NOTICES.txt']}
    if record['version'] != current or {f['name'] for f in record['files']} != expected | {'latest.yml'}:
        raise ValueError('保留版本的分发记录不完整')
    for entry in record['files']:
        file = downloads / entry['name']
        if file.stat().st_size != entry['bytes'] or digest(file) != entry['sha256']:
            raise ValueError(f'保留载荷校验失败：{file.name}')
    for suffix in ['.exe', '.exe.blockmap']:
        if digest(downloads / f'LycanSync-setup{suffix}') != digest(downloads / f'LycanSync-{current}-windows-x64-setup{suffix}'):
            raise ValueError('下载别名与当前版本不一致')

    actions = {}
    retired = {v: p for v, p in installers.items() if version_key(v) < current_key}
    known_installers = {}
    for file in installers.values():
        known_installers.setdefault(file.stat().st_size, []).append(file)
    staging = sorted(p for base in (root, downloads) for p in base.iterdir()
                     if p.name.startswith('incoming-') and p.is_dir())
    moves = archive_moves(root, staging)
    roots = [root / 'releases', root / 'incoming', root / 'download-backups', *staging]
    for directory in roots:
        if not directory.exists() or directory.is_symlink():
            continue
        for parent, dirs, files in os.walk(directory, followlinks=False):
            dirs[:] = [name for name in dirs if not (Path(parent) / name).is_symlink()]
            for name in files:
                file = Path(parent) / name
                if file.is_symlink():
                    continue
                canonical = downloads / name
                if ARTIFACT.fullmatch(name) and canonical.is_file():
                    if file.stat().st_size == canonical.stat().st_size and digest(file) == digest(canonical):
                        actions[file] = 'duplicate'
                elif name.endswith('.exe'):
                    # 历史回退别名只有与已发布安装包逐字节相符时才清除。
                    for candidate in known_installers.get(file.stat().st_size, []):
                        if digest(file) == digest(candidate):
                            actions[file] = 'duplicate-installer'
                            break
    for file in retired.values():
        actions[file] = 'retired-installer'
    for file in downloads.iterdir():
        match = ARTIFACT.fullmatch(file.name)
        if file.is_file() and not file.is_symlink() and match and version_key(match[1]) < current_key:
            actions[file] = 'retired-release-artifact'
    cutoff = (datetime.now(timezone.utc) - timedelta(days=3)).timestamp()
    maintenance = root / 'maintenance'
    if maintenance.is_dir():
        for file in maintenance.iterdir():
            # JSON/TXT 也可能是维护配置或说明，只自动清理日志和本工具生成的报告。
            report = re.fullmatch(r'release-cleanup-\d{8}T\d{6}(?:\d{6})?Z\.json', file.name)
            if file.is_file() and not file.is_symlink() and (file.suffix == '.log' or report) and file.stat().st_mtime < cutoff:
                actions[file] = 'expired-maintenance-report'
    plan = [{'path': str(p.relative_to(root)), 'reason': reason, 'bytes': p.stat().st_size,
             'inode': p.stat().st_ino, 'modifiedNs': p.stat().st_mtime_ns} for p, reason in sorted(actions.items())]
    result = {'current': current, 'keepInstallers': [current], 'removeFiles': len(plan),
              'logicalBytes': sum(row['bytes'] for row in plan), 'applied': False,
              'status': 'incomplete' if apply else 'preview',
              'moves': [{'from': source.relative_to(root).as_posix(), 'to': target.relative_to(root).as_posix()}
                        for source, target in moves]}
    if not apply:
        return result, plan
    if (downloads / 'latest.yml').read_bytes() != manifest:
        raise ValueError('更新入口已变化，停止清理')
    maintenance = root / 'maintenance'
    maintenance.mkdir(mode=0o700, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    report = maintenance / f'release-cleanup-{stamp}.json'
    # 同秒重试保留每次删除清单；已有同名文件或链接时，在删除前明确停止。
    with report.open('x') as stream:
        stream.write(json.dumps({'summary': result, 'files': plan}, indent=2) + '\n')
    report.chmod(0o600)
    free_before = shutil.disk_usage(root).free
    for name in ['incoming', 'incoming/legacy', 'releases', 'backups']:
        (root / name).mkdir(mode=0o700, exist_ok=True)
    (root / 'incoming').chmod(0o700)
    for row in plan:
        file = root / row['path']
        stat = file.stat()
        if stat.st_ino != row['inode'] or stat.st_size != row['bytes'] or stat.st_mtime_ns != row['modifiedNs']:
            raise ValueError(f'待清理文件发生变化：{row["path"]}')
        file.unlink()
    # 仅执行预检时列出的移动，不把清理期间新出现的上传目录带走。
    for source, target in moves:
        if source.is_symlink() or target.parent.is_symlink() or target.is_symlink() or target.exists():
            raise ValueError(f'归档路径发生变化：{target.relative_to(root)}')
        source.rename(target)
    result['freeBytesAfter'] = shutil.disk_usage(root).free
    result['freedBytes'] = result['freeBytesAfter'] - free_before
    result['report'] = str(report.relative_to(root))
    result['applied'] = True
    result['status'] = 'completed'
    report.write_text(json.dumps({'summary': result, 'files': plan}, indent=2) + '\n')
    return result, plan


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root', type=Path)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    result, _ = maintain(args.root, args.apply)
    print(json.dumps(result))
