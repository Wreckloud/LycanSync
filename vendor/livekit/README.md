# 固定的 LiveKit 配套修复

0.4.13 使用已验收的上游提交：

- 客户端：[client-sdk-js 1ca3298](https://github.com/livekit/client-sdk-js/commit/1ca329862a0ca62db82147ad11bf751c570b406b)，包含 [#2221](https://github.com/livekit/client-sdk-js/pull/2221)。
- 服务端：[livekit 0d762b4](https://github.com/livekit/livekit/commit/0d762b4e5062c4407712fef74f473dbc5a16cfac)，包含 [#5122](https://github.com/livekit/livekit/pull/5122)。

包内版本仍是 2.23.0 / 1.13.11。SDK 仅在服务端协议至少为 19 时停止已取消发布的 transceiver，服务端配套修复防止复用时错误匹配媒体。涉及协议配套的升级先部署服务端，再发布客户端。后续官方版本覆盖配套修复和共享升档修复并通过回归后，可统一替换。

服务端应用 `server-screen-share-recovery.patch`。对于 H.264 屏幕共享，拥塞解除约 6 秒后检查一次，必要的后续检查安排在约第 9 和第 12 秒。重新拥塞会取消后续检查。连接稳定、请求的更高层正在发送且切换符合现有带宽预算时，已降至中间层的画面可以恢复到更高清晰度。此改动沿用协议 19。

在 r3 中，低码率预览中断数秒后仍可能只请求重传旧包。转发服务在已有重传队列里检查同批首次请求。只有 H.264 屏幕共享曾有更高层，订阅上限、当前层和目标层都在最低层，且连续至少 64 个包跨越至少一秒的媒体时间，才向该层请求关键帧。保留原重传行为和上游限频，同一订阅五秒内最多补一次。短缺口、同一大帧、重复请求、切层、暂停和已关闭的订阅不触发。服务端按实际订阅层识别，主动请求最低层的主画面也可能符合条件。同层其他观众会收到这张关键帧。

在 r4 中，接收端反馈带宽的多层屏幕共享沿用原升档目标，单轮填充探测的计划时长最多 600 毫秒。即使填充发不够，分配器也会在满一秒后的周期检查结束该轮，照常等反馈结算。首次重试沿用默认 3 秒。同一轨道、同一空间层之间连续探测且估计容量没有上升时，后续起点至少隔 6 秒。原有拥塞退避仍可让等待更久。估计容量上升、目标变化、暂停恢复和连接回稳均不沿用这项额外等待。保留上游的摄像头、发送端估计和媒体探测策略。

离线模拟连续 120 秒无明确结果，基础画面约 450 kbps，下一层按 12 Mbps 计算。旧版、只限计划时长、r4 请求的填充约 172、39、20 MB。下一层为 1.5 Mbps 时 r4 约 1.85 MB。模拟统计的是探测器请求字节，不含媒体、重传和协议开销。弱网转好后可能比只限时多等约 3 秒才再次尝试，实际升档还取决于反馈和关键帧。上线前对照同一路限速与解除限速，检查探测字节、实际切层时间和语音丢包。

`provenance.json` 固定源码归档、服务端补丁、SDK 安装包、SDK ESM 和 Linux amd64 服务端的 SHA-256。SDK 安装包纳入 Git，npm lock 同时锁定其完整性。服务端二进制放在忽略的 `release/livekit/livekit-server`，部署打包时验证补丁和二进制，ZIP 收入二进制及来源记录。

## 重建

从 `https://codeload.github.com/livekit/client-sdk-js/tar.gz/<sdkCommit>` 和 `https://codeload.github.com/livekit/livekit/tar.gz/<serverCommit>` 下载源码，先对照 provenance 校验归档。

SDK 使用 Node 22.22.3、pnpm 10.34.7 和上游冻结锁文件。Windows 上应用 `sdk-windows-build.patch`，只修正 Rollup 对绝对路径的判断，不修改运行逻辑。运行 `pnpm install --frozen-lockfile`、`pnpm build`、`pnpm pack`；核对生成的 `dist/livekit-client.esm.mjs` 与安装包校验值。归档的文件时间可能使重新打包后的 tgz 校验值不同，不能直接更新校验值跳过审查，需比较实际内容。

服务端使用 Go 1.27.3。将已校验的上游归档解到独立源码目录，避免在 LycanSync 的 Git 工作区内部执行 `git apply`。将补丁的绝对路径设为 `rtc_patch`，对照 `serverPatchSha256` 校验后，在独立源码目录执行下列命令。

```sh
export GOTOOLCHAIN=local GOMAXPROCS=1 GOMEMLIMIT=850MiB
test "$(go env GOVERSION)" = go1.27.3
git -c core.autocrlf=false apply --whitespace=error-all --check "$rtc_patch"
git -c core.autocrlf=false apply --whitespace=error-all "$rtc_patch"
go test -mod=readonly ./pkg/sfu ./pkg/sfu/streamallocator -run '^(TestForwarder|TestCheaperScreenShareRecheck|TestScreenSharePreview|TestScreenProbe)'
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -mod=readonly -p=1 -trimpath -buildvcs=false -o livekit-server ./cmd/server
sha256sum livekit-server
```

保留默认模块校验数据库；不得修改 go.mod/go.sum 以绕过校验。将匹配的二进制放入上述 release 路径，再运行 `deploy/package-server.ps1`。部署包的 `livekit/` 包含固定 Alpine 基础镜像的 Dockerfile、校验过的二进制、上游许可证与 provenance。运行 `docker compose build livekit` 构建配套镜像；不要沿用旧 VM override 中的 1.13.6 镜像。

历史验收覆盖重复共享、录制、即时回放、换源、重连、离房及 30 分钟多人显示；不代表真实麦克风、外网弱网或所有游戏场景已验收。
