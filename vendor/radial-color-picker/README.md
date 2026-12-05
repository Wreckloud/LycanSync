# Radial Color Picker 6.0.0

本地包基于 [npm 官方发行包](https://registry.npmjs.org/@radial-color-picker/vue-color-picker/-/vue-color-picker-6.0.0.tgz)，保留上游 MIT 许可证。

`window-aware-input.patch` 只修改浏览器 ESM 入口。拖动监听绑定到色环所在的文档，以支持 LycanSync 独立的远控窗。指针从外圈开始拖动，`mouseup` 或 `touchend` 提交颜色，取消手势和卸载不提交。常显模式的中央色块仅提供预览，键盘通过方向键和 `Enter` 选色。

升级时在原版压缩包解包目录应用补丁，再打包原有 `package/` 目录。更新前端锁文件后，运行 `viewing.spec.ts` 的 `@annotation-colors` 回归。
