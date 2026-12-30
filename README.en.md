# Codex Monitor

[简体中文](README.md) · **English**

<img src="CodexMonitor.png" width="88" alt="Codex Monitor">

Codex Monitor is a floating WPF window for Windows x64. It follows the local chat you open in the desktop app and shows estimated context usage, cumulative input and output tokens, and the cache hit rate. You can pin a chat, minimize the monitor to the system tray, and restore its position on startup.

Manual compaction uses the desktop app’s own App Server connection. It leaves the message composer untouched. The monitor interface is in Simplified Chinese.

## Install

You need Windows 10 or 11 x64, .NET Framework 4.8, Node.js 22 or later on your PATH, and a ChatGPT desktop installation that includes `resources/codex.exe`.

1. Keep the entire repository in a permanent folder. The bundled executable is unsigned. You can review the source and build it yourself before installing.
2. Open ChatGPT and exit any running copy of Codex Monitor. In PowerShell, run `.\setup.ps1` from the repository root. It backs up any existing desktop executable with the same name, generates local bridge settings, and creates a shortcut.
3. Fully quit ChatGPT, including its tray instance. Double-click **ChatGPT 桥接版** on the desktop to launch the app and monitor together.
4. Open a local chat. Wait for the current reply to finish and for the button to show **已连接** (connected). Click **手动压缩当前会话** (compact the current chat). Compaction changes the context used for later replies. Each submission starts a two-minute cooldown.

For statistics alone, launch `Codex Monitor.exe` directly. Right-click the window to select a chat or toggle launch at sign-in. Run setup again after moving the repository or updating the desktop app.

## Build and test

- Run `.\build.ps1` to build `Codex Monitor.exe` with the Windows .NET Framework x64 C# compiler.
- After setup, run `.\build.ps1 -Test` for the offline Node.js tests and a simulated compaction in a temporary session. The test client is in [IntegratedProbe.cs](IntegratedProbe.cs).
- Optionally, run `python make_icon.py` with Pillow installed to regenerate the icon files.

## Data and limitations

The monitor reads local session logs and the desktop routing database under `%USERPROFILE%\.codex`. It divides the latest `last_token_usage.total_tokens` by `model_context_window` to estimate the share of context in use. Log updates can lag. Cumulative totals count usage across turns and can exceed the current context window. Desktop updates may change internal paths or log formats.

The bridge relays standard input and output between the desktop app and its CLI. Only run bridge code you trust. The local named pipe connection file at `%LOCALAPPDATA%\CodexMonitor\endpoint.json` contains a runtime token. Keep it private. The configured model service handles compaction, which may count toward your usage.

## Disable or remove

Fully quit ChatGPT and reopen it from its usual shortcut to bypass the bridge. To uninstall, first disable launch at sign-in in the monitor menu. Exit both apps, then remove the bridge shortcut, desktop monitor executable, repository folder, and `%LOCALAPPDATA%\CodexMonitor`. Window position is stored under `HKCU\Software\CodexMonitor`.

## Credits

The [bridge](bridge/) is adapted from [haoranliu66/codex-context-compact](https://github.com/haoranliu66/codex-context-compact/tree/70f017a2f456956626625c1ac5db4b1fa35241bc) under the [Apache License 2.0](bridge/LICENSE). This project modifies `bridge/src/bridge-host.mjs` and adds a desktop launcher and manual compaction tests. Monitor mode uses a local named pipe and disables automatic continuation and extra MCP registration.
