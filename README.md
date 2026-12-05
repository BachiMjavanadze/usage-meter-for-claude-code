# Usage Indicator for Claude Code

Shows your Claude Code usage limits in the `VS Code` status bar, so you don't have to type `/usage` in the Claude Code panel.

![Image](https://raw.githubusercontent.com/BachiMjavanadze/usage-meter-for-claude-code/refs/heads/main/media/usage-tooltip2.webp)

> Not affiliated with Anthropic.

## Features

- The status bar shows the usage of the current 5-hour session (for example, `42%`).
- The popup that appears when you hover over the status bar shows the 5-hour and weekly limits with progress bars and reset times.
- The popup also shows the context window of the Claude Code chat on your screen, with its title and the numbers Claude Code reports for `/context` (for example, `11% (45.6k/400k)`). It follows the chat in the side panel and the chat in the editor tab you click; with both, the one you switched to or sent a message in last. When you switch chats, it reads the new chat at once. When no chat is open in the folder, the popup says so.
- The data is read every minute. To read it at once, click the refresh icon in the popup, or run **Usage Meter for Claude Code: Refresh** from the Command Palette.

## Requirements

- The Claude Code extension, signed in with a Claude subscription (Pro or Max).

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `usageMeterForClaudeCode.showPercentage` | `true` | Show the usage percentage of the current 5-hour session next to the icon in the status bar. When off, the status bar shows only the icon. |

## Known limitations

- The extension reads usage through an experimental method of the Claude Agent SDK, so a future SDK update can break it.
- Each update starts a short Claude Code process, so reading takes a few seconds.
- Claude Code doesn't tell other extensions which chat is on the screen, so the extension finds it in files that Claude Code saves for itself. A Claude Code update can change them; the popup then shows the open chat you last wrote in.
- VS Code doesn't tell extensions when you only click between the side panel and a chat tab that is already active. The popup changes when you send a message there, or switch to another chat.
- Two chat tabs with the same title can't be told apart: of those, the one you last wrote in is shown.

## License

MIT
