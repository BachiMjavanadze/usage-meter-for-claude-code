# Usage Meter for Claude Code

Shows your Claude Code usage limits in the `VS Code` status bar, so you don't have to type `/usage` in the Claude Code panel.

![Image](https://raw.githubusercontent.com/BachiMjavanadze/usage-meter-for-claude-code/refs/heads/main/media/usage-tooltip.webp)

> Not affiliated with Anthropic.

## Features

- The status bar shows the usage of the current 5-hour session (for example, `42%`).
- The popup that appears when you hover over the status bar shows the 5-hour and weekly limits with progress bars and reset times.
- A click on the refresh icon in the popup reloads the data.

## Requirements

- The Claude Code extension, signed in with a Claude subscription (Pro or Max).

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `usageMeterForClaudeCode.refreshMinutes` | `1` | How often the usage is read, in minutes. The status bar and the popup change only when the numbers change. `0` reads only when you click Refresh in the popup. |
| `usageMeterForClaudeCode.showPercentage` | `true` | Show the usage percentage of the current 5-hour session next to the icon in the status bar. When off, the status bar shows only the icon. |

## Commands

- **Usage Meter for Claude Code: Refresh**

## Known limitations

- The extension reads usage through an experimental method of the Claude Agent SDK, so a future SDK update can break it.
- Each update starts a short Claude Code process, so reading takes a few seconds.

## License

MIT
