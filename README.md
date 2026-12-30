# Codex Monitor

**简体中文** · [English](README.en.md)

<img src="CodexMonitor.png" width="88" alt="Codex Monitor">

Windows x64 的 WPF 悬浮窗。跟随桌面端当前本地聊天，显示上下文估算值、累计输入输出、缓存命中率，支持锁定会话、记住位置和最小化到托盘。通过桌面端自己的 App Server 手动压缩，不操作输入框。

## 安装

1. 将整个仓库放到固定目录。需要 Windows 10/11 x64、.NET Framework 4.8、Node.js 22+ 和带有 resources/codex.exe 的 ChatGPT 桌面版。EXE 未签名，可先检查源码并运行下方构建命令。
2. 打开 ChatGPT，退出已运行的 Codex Monitor。在仓库目录的 PowerShell 中运行 `.\setup.ps1`。安装脚本会备份同名桌面 EXE，生成本机配置并写入快捷方式。
3. 完全退出 ChatGPT，双击桌面「ChatGPT 桥接版」。按钮显示「已连接」后，打开本地聊天，等本轮回复结束再点压缩。提交后有两分钟冷却。压缩会改变后续使用的上下文。
4. 仅查看统计可单独打开桌面 Codex Monitor.exe。右键可切换会话和登录启动。客户端升级、目录移动后请重新运行安装脚本。

普通快捷方式启动 ChatGPT 即可绕过桥接。卸载时先取消登录启动，退出两个程序，再删除桌面快捷方式、悬浮窗、仓库目录和 %LOCALAPPDATA%\CodexMonitor。窗口位置保存在 HKCU\Software\CodexMonitor。

## 构建和验证

- `.\build.ps1` 使用 Windows 自带 Framework64 C# 编译器生成 Codex Monitor.exe。
- 安装配置完成后运行 `.\build.ps1 -Test`，执行 Node 离线测试和临时会话模拟压缩。IntegratedProbe.cs 是独立测试客户端。
- 可选运行 `python make_icon.py` 重新生成图标，需要 Pillow。

## 数据与限制

读取用户目录 .codex 下的本地会话日志和桌面路由数据库。占用按最近一次 last_token_usage.total_tokens 除以 model_context_window 估算。日志可能延迟，累计 token 与当前窗口用量含义不同。依赖桌面版本的内部路径和日志格式。

桥接仅在专用启动方式下生效，转发桌面与 CLI 的标准输入输出。仅安装可信代码。命名管道连接信息含运行时令牌，位于 %LOCALAPPDATA%\CodexMonitor\endpoint.json，请勿分享。压缩由原有模型服务处理，可能计入用量。

## 上游

bridge/ 基于 [haoranliu66/codex-context-compact](https://github.com/haoranliu66/codex-context-compact/tree/70f017a2f456956626625c1ac5db4b1fa35241bc)，保留 [Apache-2.0 许可](bridge/LICENSE)。本项目修改 bridge/src/bridge-host.mjs，新增桌面启动器和手动压缩测试。悬浮窗模式关闭自动续跑和额外 MCP 注册，使用本地命名管道请求压缩。
