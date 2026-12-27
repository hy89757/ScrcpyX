# ScrcpyX

ScrcpyX 是一个本机运行的 Android 设备控制台，使用内置 ADB 管理 USB / Wi‑Fi 设备，并调用 scrcpy 镜像屏幕、转发音频、键盘和录制。

![ScrcpyX 设备管理界面](screenshots/devices.png)

截图来自开发预览，设备名称和序列号均为示例数据；示例 IP 使用文档保留网段。

## 启动

需要 macOS、Node.js 22.12+、Xcode Command Line Tools。首次安装：

```bash
npm install
npm start
```

`npm start` 会先执行类型检查及构建，再打开 Electron 桌面应用。设备操作需要 ADB；在“运行环境”页面可以从 Google 下载最新的 macOS Platform Tools，也可以下载官方 scrcpy 发布包。scrcpy 安装在 ADB 的托管工具目录中。

如果安装 Electron 时 npm 提示阻止了它的运行脚本，批准后重新安装运行时：

```bash
npm install-scripts approve electron
npm rebuild electron
```

开发预览（仅渲染界面，显示模拟设备，不会执行设备命令）：

```bash
npm run dev
```

## 构建 macOS 应用

在 Apple Silicon Mac 上构建 ARM64 应用：

```bash
npm run pack:mac
npm run dist:mac
```

`pack:mac` 生成 `release/mac-arm64/ScrcpyX.app`；`dist:mac` 生成可分发的 DMG 和 ZIP，位于 `release/`。首次构建需要联网下载 Electron 运行时和打包工具。

当前构建未进行代码签名或公证。首次打开时，按住 Control 点击应用并选择“打开”；如需公开分发，请配置 Apple Developer ID 签名和公证。

## 功能

- 实时扫描 ADB USB / Wi‑Fi 设备，查看型号和连接状态，可设置设备别名。
- 手动通过 `IP:端口` 连接无线 ADB，支持断开单台或全部无线设备。
- 在 USB 设备上开启可配置的 TCP/IP 调试端口（默认 5555）。
- 扫描指定 IPv4 CIDR 网段或末段 IP 区间（如 `192.168.1.10-30`）的全部 TCP 端口（1–65535），并连接发现的设备。每次最多 512 个地址；扫描耗时随范围增加。
- 用 scrcpy 镜像并控制设备：默认镜像时息屏；关闭镜像后自动返回桌面并息屏。还可设置 `max-size`、视频码率、音频、键盘后端、触控显示、保持唤醒和 MP4 录制。
- 应用内置 Google 官方 macOS Platform Tools，无需预装 adb；运行环境页面可下载并更新最新 ADB。
- 运行环境页面可从 scrcpy 官方 GitHub Releases 下载并更新 macOS Apple Silicon / Intel 版本；scrcpy 与 ADB 保存在同一托管工具目录。
- 支持通过 GitHub Releases 检查应用更新、下载更新包并重启安装。

## 设备连接

1. 用 USB 连接手机并启用开发者选项中的 USB 调试，在手机上确认 RSA 授权。
2. 无线连接可先点 USB 设备卡片上的“开启 5555”，然后添加手机当前局域网 IP，例如 `192.168.1.42:5555`。也可以扫描自己的局域网端口。
3. Android 11 及更高版本的“无线调试”配对端口通常不是 5555；请先在系统设置中配对/连接，或使用支持的 ADB 配对工作流。
4. 连接后选择设备并启动 scrcpy。UHID 键盘适用于大多数设备；如果设备不支持，可切换为 SDK 或 AOA。

## 安全与限制

- ADB 和 scrcpy 命令通过 Electron 主进程执行，使用参数数组而非 shell 拼接；渲染进程启用隔离上下文，不直接访问 Node.js。
- 端口扫描仅检查用户输入的 IPv4 网段；全端口扫描每次最多 512 个地址。请只扫描你拥有或有权管理的网络。
- ADB 更新从 Google 官方 `dl.google.com` 获取。更新器当前只支持 macOS Apple Silicon / Intel 官方 Platform Tools；其他系统可以使用系统安装的 ADB。
- scrcpy 更新器仅从 GitHub 官方 API / Releases 获取 macOS 安装包，并校验 SHA-256；其他系统可继续使用系统安装的 scrcpy。
- Android 的无线调试方式受 Android 版本和厂商设置影响。若 5555 连接失败，使用手机“无线调试”页面提供的配对/连接流程。
- 启动镜像时如果启用了录制，会在所选目录按设备标识和时间创建 MP4 文件。

