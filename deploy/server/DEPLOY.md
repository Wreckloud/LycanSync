# LycanSync 单机部署包

本包用于当前测试阶段，面向 Linux x86_64，需预先安装 Docker Engine、Docker Compose v2 和 Python 3，下载目录所在文件系统需支持硬链接。不需要在服务器安装 Java、Node 或 Rust。首次启动仍需要联网拉取镜像并构建 API 镜像。

Ubuntu 24.04 或 CentOS Stream 9/10 可按各自的 [Docker 官方安装说明](https://docs.docker.com/engine/install/) 准备环境；旧 CentOS 的版本和已有 Docker 需先核实，不保证可运行当前镜像。Caddy 文件挂载使用 `ro,Z` 以适配 SELinux，不要求关闭 SELinux。

### 新虚拟机首次安装

第一次部署和邀请朋友，可以先按 [服主首次安装手册](QUICKSTART.md) 操作。

在装好 Docker Engine、Compose v2 和 Python 3 的 Ubuntu 虚拟机上，解压完整发布 ZIP，在包目录运行：

```bash
python3 install.py
```

供外网朋友使用时，输入已配置的域名和客户端能到达的媒体入口 IPv4。只做局域网测试时，第一项输入虚拟机的固定 IPv4，脚本会选择内网配置；按第 3 节导出测试 CA。脚本在本机生成两个独立密钥，并将 Compose 文件选择保存在私有的 `.env` 中。中断后可从同一目录再次运行，沿用已有配置和容器。手动安装和版本升级按下文操作。

终端确认本机 API 就绪后，按提示查看服主激活链接。在外网用全新 Windows 用户打开邀请、下载安装并确认入群，再测试双向语音和屏幕共享。包内客户端的默认地址和更新源应在发布时核对；脚本不会更改 DNS、配置穿透或重打客户端。

## 1. 准备地址和网络

- `SERVER_DOMAIN`：API 使用 `https://域名`，LiveKit 信令使用同一域名的 `wss://域名:8443`。
- `MEDIA_ADVERTISE_IP`：所有测试客户端能直接访问的服务器 IPv4，不能填写 `127.0.0.1`、Docker 容器地址或域名。公网服务器填公网 IP；同一局域网的 VMware 测试填虚拟机 IP，建议桥接网络。
- 需要 TCP 80、443、8443、7991 和 UDP 7992。80 用于证书申请，7991/7992 是媒体流，不经过 HTTPS 代理。PostgreSQL、API 18080 和 LiveKit 7990 不向宿主机公开。
- Caddy 默认自动申请可信证书，需要域名 DNS 指向服务器，且互联网能访问服务器的 80/443。仅有内网虚拟机 IP 时，不能直接按本配置申请公网证书。请先确定测试网络方案，不要禁用客户端证书校验。
- 当前未提供 TURN；严格 NAT、防火墙或运营商网络下可能无法传输媒体。先在同一局域网验证，再验证公网。

群消息 GET 的 JSON 响应由 Caddy 按客户端 `Accept-Encoding` 协商 zstd 压缩；不支持 zstd 时保持未压缩响应。登录凭据、下载及 RTC 信令沿用原处理，不需要修改 API 或客户端。已有部署需更新所用的 `Caddyfile` 或 `Caddyfile.lan` 并重新加载 Caddy 后生效。

## 2. 配置并启动

配套固定 LiveKit 客户端提交 `1ca3298` 与服务端提交 `0d762b4`（协议 19），包含重复共享停止后的资源回收修复。服务端另应用 H.264 屏幕共享恢复补丁。部署包的 `livekit/` 包含经 SHA-256 校验的 Linux amd64 二进制、Dockerfile、来源记录与许可证，Compose 直接组装镜像。旧本机覆盖文件如果固定了其他 LiveKit 镜像，需同步移除覆盖或更新为 `lycansync-livekit:1.13.11-0d762b4-share-recovery-r4`。源码和重建方法见仓库 `vendor/livekit/README.md`。

只更新媒体服务时，先保留现行镜像与配置，运行 `docker compose build livekit`。确认语音房无人后，运行 `docker compose up -d --no-deps livekit`，再检查健康、入房与共享。涉及 API 配套升级时，同步备份并更新 API，验收后再发布所需客户端版本。

房间编码配置保留原默认格式，并显式注册 H.264 Baseline `42001f`（packetization-mode=1），供双方能力协商。仅启用 H.264 MIME 不会注册固定服务端中需要精确格式的这一条目。该配置不保证所有设备都使用硬件编码，实际实现与输出画质仍需运行验证；原 Constrained Baseline 等格式继续保留。已有部署需在无人通话时更新并重启 LiveKit，重新建立连接后才会重新协商，单独替换 YAML 不会改变现有轨道。

聚焦共享时，高清层可能尚未恢复发送，第一次请求关键帧会错过。部署配置将 LiveKit 空间层 2 的关键帧请求最短间隔从默认 1 秒缩短至 200 毫秒，低层和中层保持默认。该设置作用于所有使用该层的视频轨道。若弱网下关键帧突增并影响语音，移除 `rtc.pli_throttle.high_quality` 及空的父项，在无人通话时按上文重建 LiveKit 容器。

解压后进入包目录：

```bash
cp .env.example .env
openssl rand -hex 32
openssl rand -hex 32
nano .env
```

把两个独立随机值分别填入 `POSTGRES_PASSWORD` 和 `LIVEKIT_API_SECRET`，再填写域名和 IP。

```bash
chmod 600 .env
docker compose config --quiet
python3 install.py --prepare-downloads && docker compose up -d --build
docker compose ps
docker compose logs --tail=100 api livekit caddy
curl https://你的域名/actuator/health
```

健康接口应返回 `{"status":"UP"}`。首次启动自动创建数据库并执行 Flyway 迁移，包括 V13 邀请账号、V14 私密群成员和 V15 音乐动态迁移；V14 从旧全员测试群只保留群主，群资料与聊天记录保留。V15 仅放宽动态类型约束，保留原有数据；须先备份并更新 API、确认迁移成功，再发布支持音乐动态的客户端。不要把本包直接指向未备份的现有开发数据库。

默认 `ACCOUNT_MODE=invite`，关闭测试注册和密码登录。必须使用新的独立数据库；已有测试账号的数据库切换邀请模式会明确拒绝启动，不自动删除数据。

0.2.20 的资料卡动态还需要 V16 迁移，给现有在线状态表增加独立展示开关、上次公开在线时间和最近一段公开游戏；不新增活动历史表。迁移仅从旧的公开在线记录回填时间，不从旧离线／隐身心跳推算，也不补造游戏历史。升级时先备份数据库，再更新 API 并确认 V16 成功，最后发布客户端；旧客户端省略新开关字段时沿用服务端已收到的选择。

0.4.25 包含 V21 迁移，为待使用邀请与恢复链接保存可再次读取的凭据，仅服主可读取；链接使用或撤销时清除。已有链接的摘要不能还原，不会自动作废，需在链接管理中主动重新生成。升级前备份数据库，先更新 API 并确认 V21 成功，再发布客户端。数据库和备份继续按凭据保护。

首次激活：

```bash
docker compose exec -T api cat /var/bootstrap/admin-activation.txt
```

复制输出链接到浏览器，下载应用后返回原页面点击“打开应用”，点击“确认激活”创建服主账号，无需设置密码。激活链接 12 小时有效；未激活时重启 API 会生成新链接，旧链接失效。激活文件在私有 `account-bootstrap` 卷中，不能映射到公开网站；输出不要分享给成员。激活后的重启会删除旧文件。

**已有服主恢复登录**

启用多设备后，想保留原登录请按「多设备迁移准备」中的配对步骤操作，服主与成员相同。以下找回流程会退出其他设备。

在服务器部署目录的私人终端运行以下命令。命令使用当前 Compose 项目的 API 地址和 PostgreSQL，不重启容器，也不会重新安装服务。

```bash
sudo python3 install.py --owner-login
```

在新设备点「服主登录」，粘贴完整链接，点「检查链接」，核对服务器地址后再点「确认登录」。也可在浏览器打开链接，点「打开应用」。链接 10 分钟内有效，只能用一次。重新运行命令会立即作废上一条未使用的服主登录链接。生成、检查和取消都不改变会话或交接状态。确认成功后，旧设备退出，待确认的服主转让自动取消，保留原账号、资料、群组、权限及 QQ 绑定。

**能操作部署终端和数据库的人可以登录当前服主的个人账号。** 不要转发链接或在共享终端、录屏和日志中展示。转让服主时应同步移交服务器管理权限并撤销原管理者的访问。交接后，旧链接失效，仍能管理服务器的人可以为新服主生成新链接。

转让时，在「设置 → 服主管理 → 转让服主」中选择接任人，复制显示的完整命令到部署目录执行。命令格式为 `sudo python3 install.py --transfer-owner <成员ID>`。核对终端中的昵称和账号 ID 后输入 `yes` 发起，其他输入取消。已有转让必须先撤回或等它过期。对方在 24 小时内打开「设置 → 账号设置 → 查看转让」确认接任或拒绝。接任后原服主成为普通成员，两人的账号、群组和 QQ 绑定不互换，未使用的账号链接失效。交接期间不要用服主登录链接确认登录，否则会取消转让。

**升级前先确认服主能进入部署目录并操作 Docker Compose，只有旧恢复密码的人应先取得终端权限。** 先备份数据库，更新部署目录的 `install.py` 和 API，再更新客户端。V37 删除旧密码摘要及关联字段，原密码无法再登录或设置，单独换回旧 JAR 无法恢复。已有账号、会话、待确认转让和 QQ 绑定保留。不需要新增配置。解绑 QQ 只需在客户端确认，当前登录保留。

在服主设置“服主管理”中生成每人一条的 3 天邀请，或为原成员生成 12 小时恢复链接。成功恢复后旧会话失效，原资料和权限保留。本机和虚拟机同样使用邀请登录，运行环境不支持 `ACCOUNT_MODE=test`。

`downloads/LycanSync-setup.exe` 是网页使用的安装程序别名；版本化的安装包、同名 `.blockmap` 和 `latest.yml` 供自动更新使用，由 Caddy 提供，API、PostgreSQL 仍不直接暴露。`package-server.ps1` 检查清单版本、名称及 SHA-512 与安装包一致，再按同批 `LycanSync-版本-release.json` 核对全部分发文件的大小与 SHA-256；复制后复核，拒绝缺失、损坏或版本不符的材料。首次接入自动更新需手动安装 0.0.4 或以后版本。

### 可选的 QQ 登录

默认关闭。服主激活后可按[首次配置流程](QUICKSTART.md#可选的-qq-登录)申请并保存。标准部署已提供官网，可在私有 `.env` 中设置公开展示的备案号 `SITE_ICP_NUMBER` 和联系页面 `SITE_CONTACT_URL`，留空则不展示。联系页面必须使用不含账号密码的 HTTPS 地址，填错会阻止 API 启动。修改后按部署步骤重建 API 容器。

每次展开高级配置时读取本地配置检查结果与最近一次 QQ 身份验证结果。服务只在内存中记录成败和时间，不记录成员身份。服务重启或 App ID、App Key、回调地址改变后清空结果。主动取消授权不计为失败。腾讯授权页未返回服务器的错误无法记录，显示的时间只代表最近一次已知结果。

设置页从 `ACCOUNT_PUBLIC_URL`（标准部署使用 `SERVER_DOMAIN`）生成建议回调，不覆盖已保存的地址。多域名部署请选定一个公网 HTTPS 域名供成员连接，将官网、`/api/auth/qq/` 和 `/qq/result` 转发到同一个 API 实例。回调不能使用 IP、localhost 或显式端口。改域名后需同时修改 QQ 互联和客户端设置。

首次保存前沿用 `QQ_ENABLED`、`QQ_APP_ID`、`QQ_APP_KEY`、`QQ_CALLBACK_URL`。保存后立即以数据库 `auth_qq_configuration` 为准，数据库与备份含密钥，需按凭据保护。已存密钥不会回传，同一应用留空可保留密钥。修改配置后需重新发起授权。已有绑定时不能更换 App ID，关闭登录保留绑定。新账号首次使用 QQ 注册仍需有效邀请，已有账号需主动绑定。独立官网见[部署说明](../qq-site/DEPLOY.md)。

### Android 原生 QQ 登录（可选）

默认留空 `QQ_ANDROID_APP_ID`，沿用浏览器授权。启用前先确认网站与移动应用属于同一开发者、均已获得 [UnionID 权限](https://wiki.connect.qq.com/unionid介绍/)，且安装包的应用 ID、包名及签名与移动应用登记一致。在私有 `.env` 中单独填写移动应用的公开 App ID，保留网站 App ID、密钥和回调地址。移动 App ID 仅由部署配置提供，无需提供移动应用密钥。

重建 API 后核对 `GET /api/auth/options` 的 `qqAvailable` 和 `qqAndroidAppId`。网站登录关闭、配置不完整、移动 ID 为空、格式错误或与网站 ID 相同时，移动 ID 返回空字符串。客户端仅在该 ID 与安装包内登记值相符时使用原生授权。

用已绑定的测试账号通过网站 QQ 登录一次，再从手机授权，核对用户 ID 和原有权限。手机向固定 HTTPS 站点的 `POST /api/auth/qq/android` 提交令牌，禁止记录请求体。未匹配到网站绑定时返回 `QQ_WEBSITE_LOGIN_REQUIRED`，仅引导用户用同一 QQ 完成网页登录。无绑定的用户仍需登录原账号后主动绑定。关闭原生入口只需清空移动 ID 并重建 API，已有会话、网站绑定和注册策略保持不变。

### 将已有 Windows 客户端更新到新版本

**发版时使用的凭据。** Git 推送使用有仓库写权限的账号，HTTPS 远端可由 Git Credential Manager 在需要时打开浏览器授权。SSH 和 SCP 共用发布账号的 SSH 密钥，私钥若已加密，解锁时输入的是本机私钥口令。Linux 的 `sudo` 如需密码，在自己的 SSH 终端交互输入发布账号的系统密码。把账号、私钥加密备份、相应口令和云控制台恢复方式存入自己的密码管理器，运维交接记录对应条目名。桌面静态发布无需读取数据库密码或 LiveKit 密钥。

**1. 确认发布范围并提交。** 在源码仓库根目录运行 `git worktree list`、`git status --short --branch`、`git fetch origin` 和 `git log --oneline origin/main..HEAD`。其他窗口若使用独立工作树，分别核对分支和未提交差异。将本次要发布的改动按功能验证、提交并合入发布分支，再检查工作区。若其中有新 API，在发布记录中说明线上后端是否已经支持。只发客户端时，运行中的朋友可以继续通话。

**每次先给用户看更新日志。** 核实公网版本和对应的已发布标签，比较该标签到本次候选的提交和实际差异。由发布助手整理并在聊天里逐条展示草稿，优先写朋友用得上的功能和修复，通常三到五条。避开内部实现、账号信息、未合入或未开放的功能。候选变化时重新核对并展示最终稿。

只维护 `apps/web/release-notes.json` 一份。将 `version` 改为目标版本，`changes` 每项写一行纯文本，无需标题、序号或项目符号。旧版日志随 Git 标签保留。应用内置当前说明，打包时同一份内容写入 `latest.yml` 的 `releaseNotes`，不另传文件。日志版本与应用不符或内容为空时打包会报错。

以下 Windows 示例使用 PowerShell 7.3 或以上，从仓库根目录开始，在同一个窗口执行。填写生产 API 地址和旧版客户端内置的更新目录。先从公网清单确认旧版本，新版本号必须更高。

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$version = Read-Host '本次新版本号（例如 0.8.3）'
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw '请输入三段数字版本号' }
$site = (Read-Host '正式 API 根地址（含 https://）').TrimEnd('/')
$feed = (Read-Host '既有更新目录的完整 HTTPS 地址').TrimEnd('/') + '/'
curl.exe -fsS "${feed}latest.yml"
$root = (git rev-parse --show-toplevel).Trim()
$out = Join-Path $root "release/desktop-$version"
if (Test-Path -LiteralPath $out) { throw '该版本输出目录已存在，请先核对已有发行件' }
Set-Location (Join-Path $root 'apps/web')
npm.cmd version $version --no-git-tag-version --ignore-scripts
Get-Content -Encoding UTF8 -LiteralPath release-notes.json
git add -- package.json package-lock.json release-notes.json
git diff --cached --check
git diff --cached
git commit --only -m "release: 发布 $version 桌面测试版" -- package.json package-lock.json release-notes.json
$releaseCommit = (git rev-parse HEAD).Trim()
```

**2. 构建并核验。** 使用已准备好锁定依赖与原生构建缓存的 Windows 开发机。在同一个 PowerShell 窗口运行，确认测试退出码为 0，并保留跳过项。多人共用一个工作区时，打包期间保持该提交的源码一致。

```powershell
$env:LYCANSYNC_DESKTOP_OUTPUT_DIR = $out
$env:LYCANSYNC_PACKAGED_API_URL = $site
$env:LYCANSYNC_PACKAGED_UPDATE_URL = $feed
npm.cmd test
npm.cmd run test:electron-unit
npm.cmd run package:desktop
npm.cmd run test:installer
```

检查 `win-unpacked/resources/app-update.yml` 和 `server-config.json` 中的更新与业务地址。核对清单的版本、安装包名及更新日志。给用户展示隔离前端测试的两张截图，分别为 `tests/account-entry.spec.ts` 的 `startup-release-notes.png`（启动下载）和 `tests/client-settings.spec.ts` 的 `latest.png`（本版内置日志）。两张图都使用本次发布说明，下载进度为模拟值。手动检查发现新版的示例不作为本次发布内容。以下检查输出每个文件名，并将本地发行记录的 SHA-256 留给上传后的复核。

```powershell
$receipt = Join-Path $out "LycanSync-$version-release.json"
$record = Get-Content -Raw -LiteralPath $receipt | ConvertFrom-Json
if ($record.version -ne $version -or $record.files.Count -ne 5) { throw '版本或发行文件数不符' }
foreach ($item in $record.files) {
  $file = Get-Item -LiteralPath (Join-Path $out $item.name)
  if ($file.Length -ne $item.bytes -or (Get-FileHash $file.FullName -Algorithm SHA256).Hash -ne $item.sha256) { throw $item.name }
  $item.name
}
$installer = "LycanSync-$version-windows-x64-setup.exe"
$stream = [IO.File]::OpenRead((Join-Path $out $installer))
$digest = [Security.Cryptography.SHA512]::Create()
try { $sha512 = [Convert]::ToBase64String($digest.ComputeHash($stream)) }
finally { $stream.Dispose(); $digest.Dispose() }
$manifest = Get-Content -LiteralPath (Join-Path $out 'latest.yml')
if ($manifest -cnotcontains "version: $version" -or $manifest -cnotcontains "path: $installer" -or $manifest -cnotcontains "sha512: $sha512") { throw '更新清单与安装包不符' }
Get-FileHash -LiteralPath $receipt -Algorithm SHA256
git status --short --branch
git -c push.followTags=false push origin "${releaseCommit}:refs/heads/main"
git ls-remote origin refs/heads/main
```

**3. 上传到私有暂存目录。** 用既有 SSH 身份连接发布机，先核对主机指纹与 `hostname`，然后检查现行 `downloads/latest.yml`、磁盘余量和写权限。新建仅发布账号可读写的版本目录。用 SCP 上传 `$record.files` 对应的五个文件及 `$receipt`，发行目录以外的文件无需上传。朋友正在语音时可以用 `scp -l 12000` 将本次上传限速到约 12 Mbit/s。将远端发行记录的 `sha256sum` 与上一步留存的散列比较，再逐项核对暂存文件的字节数与 SHA-256。升级入口与回退步骤见下方。

部署 ZIP 只收集同版本安装包、`.blockmap`、OBS 源码归档、版本化许可、分发记录及 `latest.yml` 各一份。首次安装时 `install.py` 按清单自动创建安装包和块表的硬链接。手动部署的启动命令包含同一步骤。入口缺失时，可在部署目录运行 `python3 install.py --prepare-downloads`，只修复当前清单的下载入口，不启动容器。别名和原件共享内容，不能直接写入别名。升级和回退按下文切换链接，最后再换清单。

打包脚本从独立暂存目录生成新 ZIP，失败保留旧包并清理本次暂存，不收集旧输出目录、数据库、运行时密钥或本机用户文件。

将同批构建产物一起保留，不手工修改分发记录来跳过校验；旧产物没有记录时请重新执行完整客户端打包。记录用于验证一致性，不替代发布者签名。Windows PowerShell 5.1 和 PowerShell 7 均有合成打包回归，真实 Linux 启动／迁移仍按集中验收执行。

**4. 先就位版本文件，再开放更新。** 在 Linux 部署根目录执行。以下假定本次暂存在 `incoming/版本`；使用其他私有暂存位置时改 `stage`。同一时间仅由一人切换渠道。

```bash
set -euo pipefail
read -rp '本次新版本号: ' client_version
[[ "$client_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
stage="incoming/$client_version"
installer="LycanSync-${client_version}-windows-x64-setup.exe"
# 发布账号应能写入 downloads 和本次归档目录；公开文件需允许网关读取。
umask 022
df -h .
python3 - "$stage" "$client_version" <<'PY'
import hashlib, json, pathlib, sys
stage, version = pathlib.Path(sys.argv[1]), sys.argv[2]
prefix = f"LycanSync-{version}"
exe = f"{prefix}-windows-x64-setup.exe"
expected = {exe, exe + ".blockmap", prefix + "-obs-source.tar.gz", prefix + "-THIRD-PARTY-NOTICES.txt", "latest.yml"}
record = json.loads((stage / (prefix + "-release.json")).read_bytes())
if record["version"] != version or len(record["files"]) != 5 or {f["name"] for f in record["files"]} != expected:
    sys.exit("发行记录与目标版本不符")
for item in record["files"]:
    path = stage / item["name"]
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    if path.stat().st_size != item["bytes"] or digest.hexdigest() != item["sha256"]:
        sys.exit("校验失败: " + path.name)
    print("OK", path.name)
PY
chmod 644 "$stage/$installer" "$stage/$installer.blockmap" "$stage/LycanSync-$client_version-obs-source.tar.gz" \
  "$stage/LycanSync-$client_version-release.json" "$stage/LycanSync-$client_version-THIRD-PARTY-NOTICES.txt" "$stage/latest.yml"
mkdir -p releases
mkdir "releases/$client_version"
cp downloads/latest.yml "releases/$client_version/previous-latest.yml"
ln "$stage/$installer" downloads/
ln "$stage/$installer.blockmap" downloads/
ln "$stage/LycanSync-${client_version}-obs-source.tar.gz" downloads/
ln "$stage/LycanSync-${client_version}-release.json" downloads/
ln "$stage/LycanSync-${client_version}-THIRD-PARTY-NOTICES.txt" downloads/
cp "$stage/latest.yml" "releases/$client_version/latest.yml"
```

此时旧客户端仍读旧清单。从公网对新版本安装包的开头和末尾分别发起 Range 请求（`curl -fsS -D - -o /dev/null -r 0-63 URL` 和 `-r -64`），应得到 HTTP 206，`Content-Range` 总长度应与本地发行记录一致。确认源码、许可、块表和发行记录可下载，再在同一服务器终端执行切换。

```bash
cmp downloads/latest.yml "releases/$client_version/previous-latest.yml"
ln "downloads/$installer" downloads/LycanSync-setup.exe.next
mv downloads/LycanSync-setup.exe.next downloads/LycanSync-setup.exe
ln "downloads/$installer.blockmap" downloads/LycanSync-setup.exe.blockmap.next
mv downloads/LycanSync-setup.exe.blockmap.next downloads/LycanSync-setup.exe.blockmap
cp "releases/$client_version/latest.yml" downloads/latest.yml.next
mv downloads/latest.yml.next downloads/latest.yml
```

**5. 从朋友的入口验收。** 重新读取公网 `latest.yml` 并与本地原件比对。验证 `LycanSync-setup.exe`、对应的块表别名和版本化文件指向同批内容。用上个版本的更新配置和独立缓存下载一次，检查重建安装包的 SHA-512。已有客户端在下次启动时检查更新；朋友通话结束后应从托盘完全退出，再重新打开。记录版本、Git 提交、原清单位置、实测升级来源及仍待验证的功能。

**需要撤回更新时**，先确认公网清单仍是自己刚发布的版本。用旧版发行记录核对上一版安装包和块表；旧版文件已被清理时先恢复同批备份。然后在部署根目录执行以下命令，最后按第 5 步复核。已升级客户端会继续使用已装版本，修复它们需要发布更高版本。

```bash
set -euo pipefail
read -rp '要撤回的当前版本号: ' client_version
[[ "$client_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
release_dir="releases/$client_version"
cmp downloads/latest.yml "$release_dir/latest.yml"
prior="$release_dir/previous-latest.yml"
old=$(awk '$1 == "path:" {print $2}' "$prior" | tr -d '\r')
[[ "$old" =~ ^LycanSync-[0-9]+\.[0-9]+\.[0-9]+-windows-x64-setup\.exe$ ]]
test -s "downloads/$old"
test -s "downloads/$old.blockmap"
work=$(mktemp -d "$release_dir/rollback.XXXXXX")
ln "downloads/$old" "$work/setup"
ln "downloads/$old.blockmap" "$work/blockmap"
cp "$prior" "$work/feed"
chmod 644 "$work/feed"
mv -Tf "$work/setup" downloads/LycanSync-setup.exe
mv -Tf "$work/blockmap" downloads/LycanSync-setup.exe.blockmap
mv -Tf "$work/feed" downloads/latest.yml
rmdir "$work"
```

## 发布目录与保留规则

现有部署根目录保留运行入口：api.jar、Dockerfile、Compose、Caddyfile 和 .env。不为整理目录迁移正在使用的挂载点或 Docker 命名卷，也不将私有配置放入下载区。

| 目录 | 用途与规则 |
| --- | --- |
| downloads/ | 唯一公开分发目录。仅保留当前版完整发行件（安装包、blockmap、OBS 对应源码、许可证及分发记录）、稳定下载别名与最新清单；历史版本不保留作回滚。 |
| incoming/版本/ | 私有上传暂存，权限 700。核验完成再发布，不把临时目录放在 downloads 下。同一文件系统使用硬链接交付，避免复制一整套载荷；不要原地改写已经发布的文件。 |
| releases/版本/ | 当前发布记录与清单快照，不重复保存下载区已有的大载荷；旧版本不作为长期归档，清理前核对当前发布入口。 |
| backups/ | 数据库、配置和旧后端备份；私有保存，不随客户端清理自动删除。后端回退与客户端保留规则分开。 |
| maintenance/ | 维护工具与操作报告。普通日志和 release-cleanup 清理报告保留最近 72 小时；工具脚本、配置和说明保留；报告只记录相对路径、原因和大小，不记录凭据正文。 |

数据库、聊天文件、账号初始化材料及网关证书继续使用 Compose 声明的命名卷，不在发布清理范围内。旧散落上传目录收进 incoming/legacy；无法确认相同内容的文件保留，不按名字猜测删除。

先预览，再显式执行（部署根目录按实际路径填写）：

```bash
python3 maintenance/maintain-releases.py /opt/lycansync-invite
python3 maintenance/maintain-releases.py /opt/lycansync-invite --apply
```

脚本先核对当前版分发记录、校验和及下载别名，再按大小和 SHA-256 清理已确认的暂存副本，移除下载区旧版本整套发行件及 maintenance 内超过 72 小时的 .log 日志及 release-cleanup-时间戳.json 清理报告，忽略符号链接。旧目录内无法确认相同内容的文件仍需单独盘点后删除，不根据名字猜测。更新清单变化或保留载荷损坏时停止，操作清单留在 maintenance。仅手动执行，不增加定时后台任务。发布与清理应串行进行；日后如使用外部磁盘，硬链接会明确失败，需另行设计交付步骤，不静默复制到占满磁盘。

更新目录默认是打包 API 地址的 `/downloads/`，可用 `LYCANSYNC_PACKAGED_UPDATE_URL` 在构建时指定独立站点。用户切换业务服务器不改变更新目录；不要从用户填写的服务器获取并执行安装包。内网更新同样要求信任自己的测试 CA，不禁用 TLS 校验。SHA-512 检查用于发现文件损坏，不代替发布者签名；当前安装包未签名，正式对外发布前需评估签名并完成 Windows 安装升级验收。

`latest.yml`、`LycanSync-setup.exe` 和对应别名 `.blockmap` 使用 `Cache-Control: no-store`，避免更新入口保留旧内容；当前版的版本化文件不覆盖，并继续支持范围下载；源码、许可证和 blockmap 与同批发行件一起按前述规则保留或清理。若前面另有 CDN 或代理，须遵循该响应头；曾配置强制缓存时需先清除已有缓存。

请勿公开密钥、`.env`、激活文件或恢复链接。

从 0.2.15 起，入场音效处理要求 API 镜像包含 FFmpeg；仓库 Dockerfile 使用 Java 17 的 Ubuntu Noble 基础镜像，在构建时安装该软件源的 `ffmpeg`，升级 API 时须同时更新 Dockerfile 并重建镜像，不只替换 JAR。应用不将音频转码放在通话实时链路；登录用户主动上传时才短暂启动单个解码进程，8 秒超时，不排队启动多个进程。仅接受固定音频容器与本地文件协议，不接收任意 URL、路径或 FFmpeg 参数；解码子进程不继承 API 凭据环境。失败返回固定原因，不向客户端或日志输出原音频及工具正文。

临时文件位于 API 工作目录下的 `./var/audio-processing`（镜像内 `/app/var/audio-processing`），正常成功和失败均删除，不写数据库或长期音效库。开发部署可用 `AUDIO_FFMPEG_EXECUTABLE` 指定受信任的 FFmpeg 可执行文件，`AUDIO_PROCESSING_DIR` 指定服务自身可写目录；不要由请求参数决定。缺少工具仅使音效处理返回不可用，不影响已有语音／共享。音效页保存的是处理后返回的本机副本，不提供跨设备同步。

私密群权限要求后端与 Caddy 配置一起更新：8443 端口只代理 `/rtc`、`/rtc/validate`、`/rtc/v1`、`/rtc/v1/validate`，每次连接先由 `/internal/rtc/access` 验证 LiveKit 签名及当前群成员资格。该内部路径在业务入口返回 404；API 与 LiveKit HTTP 端口保持容器内访问，不直接发布。不要将 7990 映射给客户端，也不要通过另一个未校验的代理开放信令。首次从全员测试版迁移时，旧群只保留群主，并关闭旧公开语音房间；建议无人通话时部署。成员日常退出／移除只断开目标用户，不重建房间。

同版本 `compose.yaml` 配置 LiveKit 签名 webhook 到 `http://api:18080/internal/rtc/events`，用于复核迟到入房，不轮询房间。升级已有部署时需要加载这项 LiveKit 配置；先确认无人通话，再更新后端及 LiveKit，最后验证并重新加载 Caddy。不要对外开放回调路径，不关闭签名和正文 SHA-256 校验。此异步复核不等于零帧暴露保证。

### 官网客户端下载

首页仅检查本域安装包的响应头。Windows 沿用 `/downloads/LycanSync-setup.exe`。安卓试用版固定连接 `https://lycansync.wreckloud.com`，仅此域名启用多设备且对应 APK 已发布时才显示。自建服请勿直接分发该包。系统识别只影响推荐，下载仍需用户点击。邀请链接继续用于 Windows。

发布安卓试用版时，用签名验证过的 preview 包，禁止上传 lab 包或密钥。按 `qq-site/site.js` 中的版本将安装包放到 `downloads/LycanSync-<版本>-android-preview.apk`，先核对线上文件摘要、类型和长度，再更新首页。不要覆盖已有版本或改动 Windows 的 `latest.yml`。撤下对应 APK 后刷新首页即可隐藏该入口。

### 多设备语音切换

默认维持单端。Compose 将 `.env` 的 `MULTI_DEVICE_ENABLED` 传给 API 的 `lycansync.multi-device.enabled`，省略或留空都为 `false`。这是全服开关，同时影响登录、在线状态、已读和语音。先在隔离环境演练，再安排维护窗口。

1. 确认当前 API 与数据库迁移一致，至少完成 V43，备份并验证恢复。确认所有入房客户端支持新身份和激活流程。暂停新登录、配对和入房，等全部旧通话结束。切换期间保留维护者的验证入口。
2. 先保留单端，核对实际挂载的公网或内网网关。合并下述 8443 规则，保留站点自定义配置。用 `docker compose exec -T caddy caddy validate --config /etc/caddy/Caddyfile` 检查，再重载。若替换宿主机文件后容器仍看到旧内容，先修正挂载。核对运行配置并验证单端入房，失败时停止切换。
3. 核对 API 镜像及版本，设置 `MULTI_DEVICE_ENABLED=true`，执行 `docker compose config --quiet`。仅在确认镜像正确后用 `docker compose up -d --no-deps --no-build --force-recreate api` 应用。单独 restart 或再次运行 install.py 的 --no-recreate 都不会更新旧容器的环境。
4. 确认健康检查通过且 `/api/auth/options` 返回 `multiDevice: true`，完全重启客户端重新读取登录模式。通过「管理设备」配对。验证双端同时在线、隐身同步、双向语音接管、旧端重连不会抢回、单端退出不影响另一端，再恢复访问。失败时按下文暂停试用，已有新版写入后不要直接关闭开关。

固定版 LiveKit 在隐藏参与者获准后不会同步更新房间总人数。多设备模式按服务端仍存在的房间 SID 批量统计已激活的通话。异常断开后需等离房事件或下一轮校对，人数可能短时滞后。

8443 的两个网关模板都必须覆盖 `X-Lycan-Rtc-Gateway` 并使用 `copy_headers Authorization`。每次初连、重连和刷新后的信令都由 API 重新签发隐藏、禁止媒体和数据发送的入房凭证。仅当当前登录、群资格、入房代次和真实参与者 SID 一致时，`/api/rtc/voice-session/activate` 才向 LiveKit 开放媒体。切勿放开 LiveKit 直连或在代理日志中记录认证头与查询参数。

确认离房失败时，客户端可手动重试。等待加入或重连超过 45 秒后，服务端拒绝该操作再次准入。V43 记录本代次网关准入次数。必须保证每条媒体连接独立预检、凭证只转发一次，禁止绕过网关直连。若授权后 API 重启或结果未知，后台先禁止重新准入。仅放行一次且已查到对应连接时，断开并核实离房后允许重试。多次准入或旧数据须核实对应连接授权已生效后再清理，否则保留 `GRANTING`。先核对媒体连接和告警。若无法确认，须在维护窗口停止网关、API 和媒体进程，确认所有旧请求与连接均已结束，再备份并仅将受影响行改为 `IDLE`、递增 `version`，随后恢复服务。运行中不能强制清空或跳过确认。

多设备模式下，移出、退群、封禁、注销或解散遇到正在授权的连接时，业务事务先标记该代次不可用。按代次断开失败、未能核实房间关闭，或多次放行的授权仍在途时，接口返回 503 并说明「权限变更已生效，语音断开尚未确认，服务器将继续重试」。先刷新成员或账号状态，勿把这个提示当作业务回滚。后台继续核实旧连接，未知的在途授权仍受上述保护。

后台按账号顺序轮转，每轮最多检查 50 条，耗时达到 5 秒后不再启动下一条，已在执行的请求受各自超时限制。异常按批汇总，最多每 5 分钟告警一次。排查时核对 `rtc_voice_session` 中的 `GRANTING` 和 `STOPPING`，禁止按扫描顺序推断授权结果。

隔离信令回归使用 `LocalRtcApplicationIT` 和 `VoiceSessionApplicationIT`，指定 `-Dlycansync.test.livekit-image=lycansync-livekit:1.13.11-0d762b4-share-recovery-r4`。放行前仍需在同群和跨群核对第三端实际收发、断网恢复、采集停止、远控释放和关联录像可播放。

## 3. 仅内网 VMware 测试

没有公网域名或端口映射时，使用独立的内网覆盖文件，保留 HTTPS 校验。在 `.env` 中将 `SERVER_DOMAIN` 和 `MEDIA_ADVERTISE_IP` 都填写为 Linux VM 的固定 IPv4，例如 `192.168.1.50`。不要继续使用示例公网域名。

```bash
docker compose -f compose.yaml -f compose.lan.yaml config --quiet
docker compose -f compose.yaml -f compose.lan.yaml up -d --build
docker compose -f compose.yaml -f compose.lan.yaml cp \
  caddy:/data/caddy/pki/authorities/local/root.crt ./lycansync-local-ca.crt
curl --cacert ./lycansync-local-ca.crt https://192.168.1.50/actuator/health
```

Caddy 完成首次启动后才能导出证书。把**自己这台服务器导出的** `lycansync-local-ca.crt` 复制到物理 Windows 和各 Windows VM，由你手动导入“当前用户 → 受信任的根证书颁发机构”，再启动客户端。这会增加对该测试 CA 的信任；不要导入来源不明的 CA，测试结束后可以删除该证书。不要复制服务器的私钥。这个步骤只用于你自己的内网测试，不分发到普通用户。

客户端地址填写 `https://192.168.1.50`。所有后续内网维护命令都带上 `-f compose.yaml -f compose.lan.yaml`，否则会切回公网证书配置。服务器更换 IP 后，要同步修改 `.env`、客户端地址并重建连接。

内网证书由 Caddy 自动维护，默认有效期 12 小时；本配置将续期检查间隔设为 1 分钟，缩短虚拟机长时间暂停、恢复计时和校时后的检查等待。检查不等于每分钟签发证书，也不会重启网关或媒体服务。保持 Docker 开机启动和虚拟机时间同步；暂停期间无法续期，恢复网络、时钟和进程调度仍需时间，不能保证恢复瞬间即可访问。不要通过延长证书有效期、删除 `caddy-data` 或关闭客户端校验处理问题。参考 [Caddy 续期检查选项](https://caddyserver.com/docs/caddyfile/options#renew-interval) 和 [内网签发配置](https://caddyserver.com/docs/caddyfile/directives/tls#internal)。

仅更新网关配置时，在原部署目录验证并平滑加载，无需重启 API、LiveKit 或数据库：

```bash
docker compose -f compose.yaml -f compose.lan.yaml exec -T caddy \
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker compose -f compose.yaml -f compose.lan.yaml exec -T caddy \
  caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
curl --fail --cacert ./lycansync-local-ca.crt \
  -D - https://你的内网IP/downloads/latest.yml
```

当前固定的 Caddy 2.10.2／CertMagic 0.24.0 在创建证书缓存时建立续期计时器，平滑加载只更新配置，不重建已有计时器。首次修改 `renew_interval` 后，须在无人通话时额外运行一次 `docker compose -f compose.yaml -f compose.lan.yaml restart caddy`，仅重启网关，可能短暂中断下载及信令连接；其他服务不重启。后续无需定时重启。依据：[Caddy 缓存复用](https://github.com/caddyserver/caddy/blob/v2.10.2/modules/caddytls/tls.go)、[CertMagic 计时器创建](https://github.com/caddyserver/certmagic/blob/v0.24.0/maintain.go)。

确认清单版本及 `Cache-Control: no-store`，并核验版本化安装包仍支持 `Range` 请求。若 HTTPS 失败，先检查虚拟机时间、证书有效期和 `docker compose -f compose.yaml -f compose.lan.yaml logs --tail=100 caddy` 的续期错误；平滑加载只用于配置变更或明确故障排查，不设置无条件的定时重载。保留原 CA，已有客户端无需重新导入证书。

## 4. 配置 Windows 客户端

直接运行 Windows x64 安装程序；缺少所需 VC++ x64 运行库时，安装程序会启动内置的微软安装程序，可能请求管理员授权。已有满足要求的运行库则跳过。完成页可选择立即启动。

安装包预填打包时指定的服务器地址。在未登录页面展开“更多”，在其中填写服务器地址 `https://你的域名` 或内网测试 IP，然后保存并重启。已经登录时先退出，再在账号页“更多”中确认清除本机登录凭据。

地址只包含协议、主机和可选端口，不添加 `/api` 或凭据。选择写入安装目录下的 `data` 文件夹，不修改程序文件或 `app.asar`，也不禁用 TLS 校验。换服务器不会沿用另一个服务器的登录会话。内网测试仍需按前节手动导入自己服务器的 CA。

安装包未做代码签名。若安全软件阻止，请保留报告排查或使用正式签名流程，不要关闭保护或添加整盘排除。

## 5. 数据和维护

- PostgreSQL 数据位于 `postgres-data` 卷；原始文件位于 `chat-files` 卷。默认单文件 1 GiB，总文件容量 32 GiB；服主可在客户端的「服主管理 → 文件上传」调整，保存后对新上传生效。
- Caddy 证书位于 `caddy-data` 卷；不要丢弃，否则需要重新申请证书。
- `docker compose stop` 保留数据；`docker compose down` 也保留命名卷。**不要用 `down -v`，它会删除数据。**
- 备份时先停止写入，备份 PostgreSQL 和聊天文件同一时间点的数据；恢复时一起恢复。不要只备份数据库。
- 更新 API 前备份数据，替换 `api.jar` 后运行 `docker compose up -d --build api`。数据库迁移不能通过替换旧 JAR 自动回滚。
- 在登录页保存的服务器地址位于安装目录的 `data` 文件夹，更新安装包不会覆盖；未自行选择时使用新包的默认地址。

升级账号生命周期功能时先备份数据库，再更新 API，最后更新客户端。V19 增加注销时间和待确认交接信息，V37 移除 V19 的服主恢复密码字段；V22 将已注销账号的昵称统一为“账号已注销”，清空头像和签名，保留消息及共同语音历史。V23 按现有附件和上传预留总量补建缺失的文件额度记录，不覆盖已有额度。服主转让由接任者确认，未使用的账号链接随之失效。请勿通过删除用户行来模拟注销；资料清理迁移不能通过换回旧 JAR 恢复。

## 6. 首轮验收

物理主机及 Windows VM 各安装一个客户端：服主激活 → 邀请加入、跳过/保存资料 → 换电脑恢复登录与旧会话失效 → 同群聊天、图片和文件 → 双向语音 → 屏幕共享与共享声音 → 重复开关、退出重入 → 30 分钟持续运行。VM 的虚拟声卡、显卡和硬件编码能力与真实设备不同；音质和高帧率最终还需真实设备验收。

部署包的实际内容和验证记录以对应发布批次为准，打包成功不代表已在 Linux、安装版或真实媒体设备上验收。Windows 10/11 的黄色边框、进程音频及设备兼容限制仍以当前实现和实际系统为准；NSIS 安装不会自动获得 MSIX 的系统能力声明。

## 7. 对齐语音卡顿时间线

用客户端现有诊断报告，每份报告用一个 `--report 标签=路径`。需要同时观察服务器时，在部署目录用 `docker compose ps -q livekit` 找到容器，再用 `docker inspect -f '{{.State.Pid}}' <容器>` 找到宿主 PID。`ip route show default` 可核对公网出口实际使用的网卡。

在服务器上运行只读采样，观察 60 秒。读取 LiveKit 网络命名空间需要操作系统相应权限。

```bash
sudo python3 maintenance/sample-rtc-network.py --interface eth0 --livekit-pid <宿主PID> --seconds 60 > server.ndjson
```

将采样结果与客户端报告放到本机，从仓库根目录生成一张北京时间表。

```powershell
node scripts/rtc-timeline.cjs --report '发送端=sender.json' --report '听众甲=receiver-a.json' --report '听众乙=receiver-b.json' --server server.ndjson
```

可用带时区的 `--from` 和 `--to` 截取窗口。已有服务端入房等精确事件可通过 `--events` 加入，输入为 JSON 数组，每条至少有 `time`、`source` 和 `subject`。只有秒级精度的归档事件可写 `precision: "second"`。没有服务器样本时省略 `--server`。

优先按相同麦克风脱敏引用在多个听众之间对照。单路在多个听众同时受损支持检查该发送端和共用路径。多路只在同一听众受损支持检查该听众路径。服务端主机网卡和 LiveKit IPv4 UDP 计数覆盖各自整个观测范围；通过接收端计数、发送端回报和这些系统计数仍可能无法定位到具体一跳。

### 多设备迁移准备

先停旧 API、备份数据库和聊天文件，在副本验证后用新 API 升级。0.9.8（V35）先经过 V37 删除服主旧密码，再执行 V38–V43。已有登录保留原摘要和有效期，未知的创建时间留空。旧 API 按用户唯一约束写会话，不能与迁移后数据库混用。默认仍按单设备签发。启用步骤见「多设备语音切换」，客户端读取登录选项中的 `multiDevice`。恢复链接和服主找回会退出其他设备，普通登录仅在多设备模式下保留原设备。服主登录链接首次兑换时同时取消待确认的转让。重试只取回仍有效的同次登录，不可再次撤销之后添加的设备。

放行前在独立空库恢复备份，核对旧会话有效期、群成员、消息、附件和隐私起点，再跑迁移。仓库的 `LycanSyncApiApplicationIT` 会对合成 V35 数据执行 `pg_dump` 和 `pg_restore`，在还原库分段检查 V37 和 V38–V43，再向另一空库还原旧备份并验证旧会话写入。只有尚未开放新写入时才可切回成套还原的旧库、文件及旧 API。早期未发布试验库的 V38 含旧密码回执表，校验和不同，请用原始备份重建试验库，勿跳过校验。该用例不覆盖实际文件存储或生产数据量。

发现双端同时获得媒体、撤销失效、隐私泄露或消息缺失时，暂停试用，在网关暂停新登录、配对和申请语音，保留现有会话与聊天记录，使用兼容新表结构的 API 前向修正。不要直接重建用户唯一约束或覆盖升级后产生的消息。

V39 保存三分钟的配对申请。短码只供已登录者核对，原设备撤销后尚未领取的授权失效。服主与成员都在原设备「管理设备」核对新设备和核对码后点「允许登录」。服主的新设备拥有相同管理权限，请只批准本人发起的申请。设备丢失时从其他设备撤销。找回服主账号和发起转让仍需终端。切换前等待旧申请过期或取消，已在旧终端确认但未点允许的申请需要重新发起。沿用可信反向代理的来源限流，代理必须覆盖客户端提供的来源头。不要记录申请或兑换正文。

V40 拆分设备心跳和账号隐私。旧账号无法确认偏好时先隐身，由原设备迁移或本人重新设置。启用前应统一升级。已有账号写入新版隐私后不再接受旧心跳，直接关闭多设备开关会使这些账号无法更新在线状态，下次登录还可能使其他会话失效。

V42 将既有成员的阅读起点设为升级时群里的最后一条记录，保留历史，不补发旧提醒。新成员从入群时开始计算。升级前检查聊天表规模，给未读索引创建和成员回填留足维护时间。新端用未读快照和 `POST /api/chat/activity/read` 写回实际阅读位置，旧端继续使用增量，不能替新端确认已读。
