# Vue Color 3.3.3

本地包来自 [npm 官方发布包](https://registry.npmjs.org/vue-color/-/vue-color-3.3.3.tgz)，保留上游 MIT 许可证。`window-aware-input.patch` 只修改浏览器 ESM 入口。

LycanSync 将同一个 Vue 界面渲染到主窗口或观看子窗口。补丁用控件所在的窗口接收拖动和释放事件，并用该窗口的视口坐标计算色值，避免远控窗的拖动落到主窗口监听器上。升级时重新核对上游拖动实现，并运行 `viewing.spec.ts` 的 `@annotation-colors` 回归。

重建本地包时，解开原版 tarball，在解包目录执行 `git apply window-aware-input.patch`，再从同一目录将 `package/` 打回 `.tgz`，最后从 `apps/web` 安装本地包以更新锁文件。
