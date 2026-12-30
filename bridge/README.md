# Codex Context Compact

为 Windows Codex 桌面版提供模型可调用的上下文压缩与自动续跑工具。宿主桥接层使用桌面自身的 App Server，保存剩余任务，在当前轮次结束并完成压缩后启动续跑轮次。

## 环境

- Windows 10/11、Codex 桌面版、Node.js 22+
- Windows 自带的 .NET Framework C# 编译器

已在 Codex 桌面版 `26.930.3930.0`、CLI `0.160.0` 上验证桌面启动和真实聊天压缩。该集成依赖桌面启动方式，升级后需要检查兼容性。

## 使用

1. 克隆项目，在 Codex 桌面运行时打开 PowerShell：

   ```powershell
   git clone https://github.com/haoranliu66/codex-context-compact.git D:\codex-context-compact
   cd D:\codex-context-compact
   .\prepare-bridge.ps1
   ```

   脚本会查找 Codex CLI、Node 和桌面路径，生成本机启动配置。若自动查找失败，可指定路径：

   ```powershell
   .\prepare-bridge.ps1 -RealCodexPath 'C:\path\to\codex.exe' -NodePath 'C:\path\to\node.exe' -DesktopExecutable 'C:\path\to\ChatGPT.exe'
   ```

2. 退出 Codex 桌面，再从 PowerShell 启动桥接：

   ```powershell
   .\start-with-bridge.ps1
   ```

3. 在聊天中告诉 Codex：

   > 需要压缩且任务尚未完成时，将目标、已完成工作、剩余步骤、文件路径和约束写入 remainingTasks，调用 request_context_compaction。返回 queued 后结束本轮，由宿主在压缩完成后自动继续。

工具由桥接层自动注册。移动项目或更换 Codex 安装路径后，重新运行 `prepare-bridge.ps1`。

## 工具

| 工具 | 用途 |
| --- | --- |
| `request_context_compaction(reason, remainingTasks?)` | 保存交接内容并排队请求压缩；提供 remainingTasks 时自动续跑 |
| `get_context_compaction_status()` | 查询压缩及续跑轮次的状态 |

`queued` 表示等待本轮结束，`submitted` 表示已经提交，`completed` 表示观察到匹配的压缩完成事件。请求冷却期为 2 分钟，排队期限为 10 分钟；队列随宿主退出而清空。

调用示例：

```json
{
  "reason": "实现已完成，测试输出较多",
  "remainingTasks": "目标：完成当前功能。已完成：修改 src/compaction.mjs。剩余：运行 npm test，修复失败项，汇报结果。约束：保持现有接口兼容。"
}
```

宿主等待压缩项目和压缩轮次成功结束，再在聊天空闲时启动一次续跑。`continuation.state` 单独记录续跑状态，`completed` 表示续跑轮次结束。新的用户操作会取消待执行的续跑；失败或未确认的提交不会自动重试。交接内容保存在宿主内存中，重启后清空。省略 `remainingTasks` 时仅请求压缩。

活跃轮次中的手动压缩会中断当前生成，因此桥接等待聊天空闲后执行。模型是否调用工具由任务情况和指令决定。

## 恢复与测试

退出桌面后运行 `.\start-normal.ps1`，即可按普通方式启动 Codex。协议诊断保存在 `logs/`，只记录事件头。

```powershell
npm test
npm run smoke:native
npm run smoke:continuation
npm run probe:active
```

`npm test` 运行离线测试；其余检查使用临时 App Server。`smoke:continuation` 验证真实后端、MCP、压缩和自动续跑的完整流程，`probe:active` 检查活跃轮次压缩行为；这两项使用本地合成模型流。

已有宿主控制 socket 的环境可参考 `codex-mcp.example.toml`，用 `install.ps1` 注册独立 MCP 服务。

## 许可证

[Apache-2.0](LICENSE)。协议参考：[Codex App Server](https://learn.chatgpt.com/docs/app-server)。
