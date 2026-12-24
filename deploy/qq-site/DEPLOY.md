# QQ 官网与账号入口

仅提供网页授权时将 `QQ_ANDROID_APP_ID` 留空。若此 API 还要为匹配的 Android 安装包提供原生 QQ 登录，先按[移动应用配置与验证](../server/DEPLOY.md#android-原生-qq-登录可选)核对两个应用的 UnionID 权限。保留原网站凭据。

此部署用于官网、QQ 授权、账号及资料，运行共用的 API，不启动媒体服务器，也不迁移局域网测试库。适用于现有 Nginx 公网服务器，独立使用 `voice.example.com` 和本机 `127.0.0.1:18081`，不替换主域名网站。

**已有部署先完成下方的[升级前检查](#升级前检查)，再重建容器。** 首次部署直接按以下步骤操作。

1. 在私有部署目录放置本目录文件及编译后的 `api.jar`。从 `.env.example` 复制私有 `.env`，填写 `SERVER_DOMAIN`、`POSTGRES_PASSWORD`、`QQ_APP_ID`、`QQ_APP_KEY`；备案号和维护者联系地址分别通过 `SITE_ICP_NUMBER`、`SITE_CONTACT_URL` 设置，权限设为 `600`；不要提交或显示它的内容。
2. `docker compose up -d --build`。数据库不对外开放；首次启动自动执行 Flyway 迁移，包括 V18 QQ 关联、V19 账号生命周期字段及 V20 QQ 登录配置。已有部署升级前先备份数据库。确认 `curl --fail http://127.0.0.1:18081/actuator/health` 成功。
3. 管理员审阅并执行 `sudo sh install-nginx.sh voice.example.com`。脚本只安装独立 Nginx 站点、为子域名申请证书和平滑重载；证书申请失败不会暴露 HTTP 登录入口。使用服务器现有 Certbot 账号，续期成功后校验并重载 Nginx。
4. 沿用首次管理员激活流程，私有激活文件位于 API 容器 `/var/bootstrap/admin-activation.txt`。首次激活需在客户端设置恢复密码；已有服主升级后自行在服主管理中配置，不自动生成密码。不能将激活链接放入官网或日志，也不能将首个 QQ 登录者直接升级为服主。
5. 服主也可在客户端“服务器配置”中填写 QQ 应用配置；保存后优先于部署变量并立即生效，数据库及备份包含 App Key，需按凭据保护。在 QQ 互联修改网站地址为 `https://voice.example.com/`，网站回调为 `https://voice.example.com/api/auth/qq/callback`。使用开发者／调试 QQ 完整验证登录、资料确认和退出，再由开发者手动提交审核。

未审核应用需核对基本信息中的调试 QQ。平台在授权页返回 `100008` 时，请核对应用编号及平台状态；服务端不能绕过腾讯的审核／调试权限。申请已进入审核、不能修改时，保留当前申请并等待结果，不能把接口和模拟验证视为真实 QQ 授权通过。

网页会话仅保存在当前页面内存；QQ access token 不落库、不发给浏览器或桌面。授权请求与发起端随机校验值绑定；桌面通过系统浏览器授权并返回原客户端。原账号需先登录，再主动绑定 QQ，不能按昵称合并。

## 升级前检查

旧模板挂载了 `chat-files` 卷，但 API 默认将附件写在容器内的 `/app/var/chat-files`。重建容器会丢失该目录里的文件。新模板通过 `CHAT_FILE_STORAGE_DIR` 使用已有卷 `/var/chat-files`，不会自动搬移旧文件。

1. 在原部署目录确认 Compose 项目名和卷名不变，暂停外部写入。用 `docker compose exec api sh -c 'echo "${CHAT_FILE_STORAGE_DIR:-/app/var/chat-files}"'` 核实旧存储路径。若有自定义挂载或路径，先按实际位置核对。确认旧目录是否存在、是否有内容，并检查卷中已有文件。检查失败时保留旧容器，禁止把读取失败当成空目录。
2. 停止 API（`docker compose stop api`），保留容器。备份独立 PostgreSQL 数据库、附件卷、旧版配置及程序到受限目录。确认备份可读且可恢复，保护其中的账号凭据和用户文件。检查和备份完成前不要执行 `down` 或重建。
3. 旧目录不存在或为空时无需迁移。有文件时，把 `BACKUP_DIR` 设为本次私有备份的绝对路径，在其中建立空的 `legacy` 目录。以下命令先从已停止的旧容器备份文件，再用临时容器只读挂载这份备份。每步成功后再继续。

   ```sh
   docker compose cp api:/app/var/chat-files/. "${BACKUP_DIR:?}/legacy/"
   docker compose run --rm --no-deps -v "${BACKUP_DIR:?}/legacy:/legacy:ro" --entrypoint sh api
   ```

   在临时容器内核对 `/legacy` 和 `/var/chat-files`。同名文件先比对 SHA-256，内容不同则停止并核对数据库记录，禁止覆盖。确认无冲突后用服务用户（UID/GID 10001）执行 `cp -Rn /legacy/. /var/chat-files/`，按原相对路径补入缺失文件。核对每个旧文件的路径、摘要及服务用户读写权限，退出临时容器后再重建。
4. 重建后确认健康检查、账号登录和原有附件读取正常，再恢复外部写入。若验证失败，保持停写，回退到匹配的程序、配置和数据备份。回退版本也应显式指定已核对的存储目录。不要删除旧备份或使用 `down -v`。

不要将这套账号库当成已迁移的测试服务器。`Dockerfile` 不包含媒体或音效处理工具，不能作为完整语音服务器发布包使用。
