"""在新的 Ubuntu 虚拟机中初始化单机部署包。"""

import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
import time
from uuid import UUID


CONFIG_MARKER = "# LycanSync install.py\n"


def initialize_config():
    config = Path(".env")
    if config.exists():
        if not config.read_text().startswith(CONFIG_MARKER):
            sys.exit("检测到手动配置的 .env，请按 DEPLOY.md 管理此部署。")
        print("继续使用已有的 .env。")
        return

    # Compose 项目名固定，换目录解压不会隔离同一宿主上的数据库卷。
    for resource in ("volume", "container"):
        existing = subprocess.check_output(
            ["docker", resource, "ls", "-q", *(["-a"] if resource == "container" else []),
             "--filter", "label=com.docker.compose.project=lycansync-server"], text=True)
        if existing.strip():
            sys.exit("已有 LycanSync 部署资源。请从原部署目录继续，或恢复对应的 .env。")

    domain = input("访问域名（仅限内网测试时填虚拟机 IPv4）：").strip().lower()
    try:
        lan_ip = ipaddress.IPv4Address(domain)
    except ValueError:
        lan_ip = None
        label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
        if (len(domain) > 253 or not re.fullmatch(rf"{label}(?:\.{label})+", domain)
                or domain.rsplit(".", 1)[1].isdigit()):
            sys.exit("请填写完整域名或 IPv4，不含协议、端口或路径。")
    media_ip = lan_ip or ipaddress.IPv4Address(input("朋友可达的媒体入口 IPv4：").strip())
    if media_ip.is_loopback or media_ip.is_unspecified or media_ip.is_multicast:
        sys.exit("媒体入口必须是客户端可达的单播 IPv4。")

    compose_files = "compose.yaml:compose.lan.yaml" if lan_ip else "compose.yaml"
    settings = {"SERVER_DOMAIN": domain, "MEDIA_ADVERTISE_IP": str(media_ip),
                "POSTGRES_PASSWORD": secrets.token_hex(32), "LIVEKIT_API_SECRET": secrets.token_hex(32)}
    lines = Path(".env.example").read_text().splitlines()
    tmp = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=".", delete=False)
    try:
        with tmp:
            tmp.write(CONFIG_MARKER + f"COMPOSE_FILE={compose_files}\n")
            for line in lines:
                key = line.partition("=")[0]
                print(f"{key}={settings[key]}" if key in settings else line, file=tmp)
        os.link(tmp.name, config)
    finally:
        os.unlink(tmp.name)


def prepare_downloads(directory):
    manifest = (directory / "latest.yml").read_text(encoding="utf-8")
    versions = re.findall(r"^version: (.*)$", manifest, re.M)
    paths = re.findall(r"^path: (.*)$", manifest, re.M)
    if len(versions) != 1 or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?", versions[0]):
        raise ValueError("latest.yml 中的版本无效。")
    installer = f"LycanSync-{versions[0]}-windows-x64-setup.exe"
    if paths != [installer]:
        raise ValueError("latest.yml 中的安装包名称与版本不符。")

    # 两个链接都能建立后再替换旧入口，避免缺少块表时只切换了安装包。
    with tempfile.TemporaryDirectory(dir=directory) as staging:
        pending = []
        for suffix in ("", ".blockmap"):
            source = directory / (installer + suffix)
            alias = directory / ("LycanSync-setup.exe" + suffix)
            if source.is_symlink() or not source.is_file() or not source.stat().st_size:
                raise ValueError(f"缺少有效的 {source}，请检查发布包是否完整。")
            if alias.is_dir():
                raise ValueError(f"下载入口被目录占用：{alias}")
            if not alias.is_symlink() and alias.is_file() and source.samefile(alias):
                continue
            link = Path(staging) / alias.name
            try:
                os.link(source, link)
            except OSError as error:
                raise OSError(f"无法创建下载入口 {alias}，请检查目录写入权限和硬链接支持。") from error
            pending.append((link, alias))
        for link, alias in pending:
            link.replace(alias)


def wait_for_api(compose):
    deadline = time.monotonic() + 120

    def probe(*args):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("检查已超时")
        return subprocess.run(compose + ["exec", "-T", *args], capture_output=True, timeout=min(5, remaining))

    def read_status(path, key):
        result = probe("caddy", "wget", "-qO-", "-T", "3", "http://api:18080" + path)
        if result.returncode != 0:
            raise ValueError(f"无法读取 {path}")
        try:
            body = json.loads(result.stdout)
        except ValueError as error:
            raise ValueError(f"{path} 响应格式异常") from error
        if not isinstance(body, dict) or key not in body:
            raise ValueError(f"{path} 缺少 {key}")
        return body[key]

    reason = "无法读取健康状态"
    while time.monotonic() < deadline:
        try:
            if read_status("/actuator/health", "status") != "UP":
                raise ValueError("健康检查尚未通过")
            # API 开始响应时，首次激活链接可能仍在生成。已激活的服务器不会保留该文件。
            initialized = read_status("/api/system/initialization", "initialized")
            if not isinstance(initialized, bool):
                raise ValueError("服主激活状态无效")
            if initialized or probe("api", "test", "-s", "/var/bootstrap/admin-activation.txt").returncode == 0:
                return initialized
            reason = "服主激活链接尚未生成"
        except ValueError as error:
            reason = str(error)
        except (subprocess.TimeoutExpired, TimeoutError):
            reason = "检查命令超时"
        time.sleep(max(0, min(2, deadline - time.monotonic())))
    sys.exit(f"本机 API 未就绪，{reason}。请检查 docker compose ps 和 docker compose logs --tail=80 api。")


def owner_login(compose):
    if not sys.stdout.isatty():
        sys.exit("请在自己的交互终端运行，避免服主登录链接写入日志。")

    # 只使用当前 API 容器的地址，不接受命令行指定账号或链接域名。
    origin = subprocess.check_output(compose + ["exec", "-T", "api", "printenv", "ACCOUNT_PUBLIC_URL"],
                                     text=True).strip().removesuffix("/")
    if not re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[0-9]+)?", origin):
        sys.exit("请检查 API 的 ACCOUNT_PUBLIC_URL，必须是 HTTPS 服务器地址。")

    token = secrets.token_urlsafe(32)
    digest = hashlib.sha256(token.encode("ascii")).hexdigest()
    # 与兑换和转让按相同顺序锁定初始化行。终端恢复没有应用内创建人，数据库只保存摘要。
    sql = f"""
DO $login$
DECLARE
    owner_id uuid;
BEGIN
    PERFORM 1 FROM system_state WHERE id = 1 AND initialized_at IS NOT NULL FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION '请先用首次激活链接激活服务器。';
    END IF;
    SELECT id INTO STRICT owner_id FROM app_user
        WHERE administrator AND deleted_at IS NULL AND banned_at IS NULL;
    UPDATE auth_access_link SET revoked_at = now(), revocation_reason = 'REPLACED'
        WHERE kind = 'RECOVERY' AND creator_id IS NULL AND target_id = owner_id
            AND consumed_at IS NULL AND revoked_at IS NULL;
    INSERT INTO auth_access_link(id, token_hash, kind, target_id, created_at, expires_at)
        VALUES (gen_random_uuid(), '{digest}', 'RECOVERY', owner_id, now(), now() + interval '10 minutes');
END
$login$;
"""
    subprocess.run(compose + ["exec", "-T", "postgres", "psql", "-Xq", "-v", "ON_ERROR_STOP=1",
                              "-U", "lycansync", "-d", "lycansync"], input=sql.encode("utf-8"), check=True)
    print("仅供当前服主本人登录，10 分钟内有效，请勿转发。上次生成的未用登录链接已失效。")
    print("确认登录后旧设备将退出，待确认的服主转让将自动取消。")
    print(f"{origin}/join#token={token}")


def transfer_owner(compose, member_id):
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        sys.exit("请在自己的交互终端核对接任成员。")
    try:
        target = UUID(member_id)
    except ValueError:
        sys.exit("接任成员 ID 无效，请在「服主管理 → 转让服主」重新选择成员。")

    psql = compose + ["exec", "-T", "postgres", "psql", "-XqAt", "-v", "ON_ERROR_STOP=1",
                      "-U", "lycansync", "-d", "lycansync"]
    # 确认期间不占用行锁。只把解析过的 UUID 和摘要写进 SQL，昵称仅供终端核对。
    candidates = f"""
        FROM app_user o, app_user u
        WHERE o.administrator AND o.deleted_at IS NULL AND o.banned_at IS NULL
          AND u.id = '{target}' AND NOT u.administrator AND u.deleted_at IS NULL AND u.banned_at IS NULL
    """
    preview = f"SELECT json_build_object('owner', o.id, 'nickname', u.nickname) {candidates};"
    result = subprocess.check_output(psql, input=preview.encode()).strip()
    if not result:
        sys.exit("没有可交接的服主或接任成员，请检查账号状态。")
    member = json.loads(result)
    owner = UUID(member["owner"])
    nickname = member["nickname"]
    print(f"接任成员：{nickname!r}  账号 ID：{target}")
    print("对方接受后，你将成为普通成员。请同步移交服务器权限，能操作终端的人可以登录新服主账号。")
    if input("确认发起转让？输入 yes 继续，其他输入取消：").strip() != "yes":
        print("已取消，未发起转让。")
        return

    digest = hashlib.sha256(nickname.encode()).hexdigest()
    sql = f"""
DO $transfer$
BEGIN
    PERFORM 1 FROM system_state WHERE id = 1 AND initialized_at IS NOT NULL FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION '请先激活服务器。';
    END IF;
    PERFORM 1 {candidates}
        AND o.id = '{owner}' AND sha256(convert_to(u.nickname, 'UTF8')) = decode('{digest}', 'hex')
        FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION '服主或接任成员已变化，请重新核对。';
    END IF;
    UPDATE system_state SET transfer_target_user_id = '{target}', transfer_expires_at = now() + interval '24 hours'
        WHERE id = 1 AND (transfer_expires_at IS NULL OR transfer_expires_at <= now());
    IF NOT FOUND THEN
        RAISE EXCEPTION '已有待确认的转让，请在服主管理中查看或撤回。';
    END IF;
END
$transfer$;
"""
    subprocess.run(psql, input=sql.encode(), check=True)
    print("已发起转让。请对方在 24 小时内打开「设置 → 账号设置 → 查看转让」确认接任。")


def confirm_device(compose, pairing_id, session_id):
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        sys.exit("请在自己的交互终端核对登录设备。")
    try:
        pairing = UUID(pairing_id)
        session = UUID(session_id)
    except ValueError:
        sys.exit("配对申请或登录设备 ID 无效，请从「管理设备」重新复制命令。")

    psql = compose + ["exec", "-T", "postgres", "psql", "-XqAt", "-v", "ON_ERROR_STOP=1",
                      "-U", "lycansync", "-d", "lycansync"]
    # 仅公开 UUID 进入命令。确认时重查原登录和申请，不占用交互期间的行锁。
    eligible = f"""
        auth_session s JOIN app_user u ON u.id = s.user_id
        WHERE s.id = '{session}' AND s.expires_at > clock_timestamp()
          AND u.administrator AND u.deleted_at IS NULL AND u.banned_at IS NULL
          AND p.id = '{pairing}' AND p.expires_at > clock_timestamp()
          AND p.approved_session_id IS NULL AND p.approved_as_owner IS NULL AND NOT p.consumed
    """
    preview = f"""
        SELECT json_build_object('owner', u.nickname, 'current', s.device_name,
                                 'device', p.device_name, 'check', p.check_code)
        FROM auth_device_pairing p, {eligible};
    """
    result = subprocess.check_output(psql, input=preview.encode()).strip()
    if not result:
        sys.exit("未找到有效的服主登录或待确认的申请，请重新核对。")
    request = json.loads(result)
    current = request["current"] or "未命名设备"
    print(f"服主：{request['owner']!r}  原设备：{current!r}  登录 ID：{session}")
    print(f"新设备：{request['device']!r}  核对码：{request['check']}")
    print("新设备将以服主身份登录。请核对两台设备上的核对码，确认都是自己的设备。")
    if input("输入 yes 确认本次配对，其他输入取消：").strip() != "yes":
        print("已取消，未确认配对。")
        return
    confirm = f"UPDATE auth_device_pairing p SET approved_session_id = s.id FROM {eligible} RETURNING 1;"
    if subprocess.check_output(psql, input=confirm.encode()).strip() != b"1":
        sys.exit("原登录或配对申请已失效，请重新核对。")
    print("终端已确认。请回到原设备点击「允许登录」。")


def main():
    os.chdir(Path(__file__).resolve().parent)
    compose = ["docker", "compose"]
    if sys.argv[1:] == ["--owner-login"]:
        owner_login(compose)
        return
    if len(sys.argv) == 3 and sys.argv[1] == "--transfer-owner":
        transfer_owner(compose, sys.argv[2])
        return
    if len(sys.argv) == 4 and sys.argv[1] == "--confirm-device":
        confirm_device(compose, sys.argv[2], sys.argv[3])
        return
    if sys.argv[1:] == ["--prepare-downloads"]:
        prepare_downloads(Path("downloads"))
        return
    if sys.argv[1:]:
        sys.exit("用法：python3 install.py [--prepare-downloads | --owner-login | --transfer-owner 成员ID | --confirm-device 申请ID 登录ID]")
    for name in ("api.jar", "livekit/livekit-server", "downloads/latest.yml"):
        if not Path(name).is_file():
            sys.exit(f"缺少 {name}，请解压完整服务端发布包后重试。")
    subprocess.run(compose + ["version"], check=True)
    initialize_config()
    subprocess.run(compose + ["config", "--quiet"], check=True)
    prepare_downloads(Path("downloads"))
    subprocess.run(compose + ["up", "-d", "--no-recreate"], check=True)
    if wait_for_api(compose):
        print("本机 API 已就绪。服主已激活，无需重复激活。")
        print("已开启多设备且原设备仍可用时，请在原设备的「账号设置 → 管理设备」配对，保留原登录。")
        print("需要找回服主账号时运行 python3 install.py --owner-login。确认登录会退出其他设备并取消待确认的服主转让。")
        return

    print("本机 API 已就绪。下一步请按 QUICKSTART.md 激活服主，再邀请朋友。", flush=True)
    if sys.stdout.isatty():
        print("以下链接仅供服主首次激活使用。", flush=True)
        subprocess.run(compose + ["exec", "-T", "api", "sh", "-ec",
                       "if [ -f /var/bootstrap/admin-activation.txt ]; then cat /var/bootstrap/admin-activation.txt; "
                       "else echo '当前没有待用的激活文件。'; fi"], check=True)
    else:
        print("请在自己的终端查看首次激活链接：docker compose exec -T api cat /var/bootstrap/admin-activation.txt")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, EOFError, subprocess.CalledProcessError) as error:
        action = {"--confirm-device": "确认服主配对", "--owner-login": "生成服主登录链接", "--transfer-owner": "发起服主转让"}.get(sys.argv[1] if len(sys.argv) > 1 else "", "安装")
        sys.exit(f"{action}未完成：{error}")
