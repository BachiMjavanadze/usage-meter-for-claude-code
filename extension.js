const vscode = require("vscode");
const path = require("path");
const fs = require("fs");

const CONFIG_SECTION = "usageMeterForClaudeCode";
const READ_TIMEOUT_MS = 30000;

let statusItem;
let refreshTimer;
let readInFlight;

// Finds the Claude Code program that the official Claude Code extension already contains,
// so this extension doesn't have to ship its own 360 MB copy
function findClaudeBinary() {
  const claudeExtension = vscode.extensions.getExtension("anthropic.claude-code");
  if (!claudeExtension) {
    throw new Error("The Claude Code extension (anthropic.claude-code) is not installed");
  }
  const fileName = process.platform === "win32" ? "claude.exe" : "claude";
  const binaryPath = path.join(claudeExtension.extensionPath, "resources", "native-binary", fileName);
  if (!fs.existsSync(binaryPath)) {
    throw new Error(`Claude Code program not found at ${binaryPath}`);
  }
  return binaryPath;
}

// Reads the usage limits through the Claude Agent SDK.
// Warning: this SDK method is experimental and can change in any SDK update.
async function readUsage() {
  // The SDK is an ES module, so a CommonJS extension loads it with import()
  const { query } = await import("@anthropic-ai/claude-agent-sdk");

  const abort = new AbortController();

  // A prompt stream that never sends a message, so no prompt is sent and no tokens are used
  async function* noPrompt() {
    await new Promise((resolve) => abort.signal.addEventListener("abort", resolve));
  }

  const q = query({
    prompt: noPrompt(),
    options: { abortController: abort, pathToClaudeCodeExecutable: findClaudeBinary() },
  });

  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error("Timed out after 30 seconds")), READ_TIMEOUT_MS);
  });

  try {
    const usage = await Promise.race([
      q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
      timeout,
    ]);
    // Shape: { five_hour: { utilization, resets_at }, seven_day: { utilization, resets_at } }
    return usage?.rate_limits ?? null;
  } finally {
    clearTimeout(timeoutId);
    abort.abort();
  }
}

// Only one read runs at a time, because each read starts a Claude Code process
function readUsageOnce() {
  if (!readInFlight) {
    readInFlight = readUsage().finally(() => {
      readInFlight = undefined;
    });
  }
  return readInFlight;
}

const REFRESH_COMMAND = "usage-meter-for-claude-code.refresh";
const BAR_WIDTH = 20;

let lastLimits;
// What the status bar shows now, so the same text or popup isn't drawn again
let renderedText;
let renderedTooltip;

function percent(window) {
  return window && Number.isFinite(window.utilization) ? `${Math.round(window.utilization)}%` : "?";
}

// A progress bar made of characters, because markdown can't draw real bars (for example, "████░░░░")
function bar(utilization) {
  const filled = Math.min(BAR_WIDTH, Math.max(0, Math.round((utilization / 100) * BAR_WIDTH)));
  return "█".repeat(filled) + "░".repeat(BAR_WIDTH - filled);
}

function formatTime(date) {
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

// For example, "today at 2:16 AM", "tomorrow at 9:00 AM", "Tue at 11:16 PM"
function formatReset(isoDate) {
  if (!isoDate) {
    return "unknown";
  }
  const date = new Date(isoDate);
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const days = Math.floor((date - startOfToday) / 86400000);
  if (days === 0) {
    return `today at ${formatTime(date)}`;
  }
  if (days === 1) {
    return `tomorrow at ${formatTime(date)}`;
  }
  if (days > 1 && days < 7) {
    return `${date.toLocaleDateString([], { weekday: "short" })} at ${formatTime(date)}`;
  }
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })} at ${formatTime(date)}`;
}

function section(title, window) {
  if (!window || !Number.isFinite(window.utilization)) {
    return `**${title}**\n\nNo data`;
  }
  return [
    `**${title}** · Resets ${formatReset(window.resets_at)}`,
    `**${Math.round(window.utilization)}%** used`,
    `\`${bar(window.utilization)}\``,
  ].join("\n\n");
}

// The popup that appears when the mouse is over the status bar item
function buildTooltip(errorMessage) {
  // The second argument turns on $(icon) syntax, so $(refresh) shows the refresh icon
  const md = new vscode.MarkdownString(undefined, true);
  // Allows the refresh link to run a command. It must be true, not { enabledCommands: [...] }:
  // VS Code compares isTrusted with ===, and an object arrives as a new copy with every status bar update,
  // so VS Code would redraw the open popup even when only the status bar text changes
  md.isTrusted = true;

  // Markdown joins several spaces into one, so the 5 spaces are written as &nbsp;
  md.appendMarkdown(
    `### [$(refresh)](command:${REFRESH_COMMAND} "Refresh")${"&nbsp;".repeat(5)}Claude Usage\n\n---\n\n`
  );

  if (errorMessage) {
    md.appendMarkdown("$(error) ");
    // appendText escapes markdown, so a link inside the error message can't become a working command link
    md.appendText(`Could not read Claude usage: ${errorMessage}`);
    md.appendMarkdown("\n\n");
  }

  if (lastLimits !== undefined) {
    md.appendMarkdown(section("Current session (5h)", lastLimits?.five_hour));
    md.appendMarkdown("\n\n---\n\n");
    md.appendMarkdown(section("Weekly (7d)", lastLimits?.seven_day));
  } else if (!errorMessage) {
    md.appendMarkdown("Loading…");
  }

  return md;
}

// Changes the status bar only when the text or the popup is different from what is shown now,
// because every tooltip change makes VS Code close the open popup and draw a new one
// Without a tooltip, only the text is changed
function render(text, tooltip) {
  if (text !== renderedText) {
    statusItem.text = text;
    renderedText = text;
  }
  if (tooltip && tooltip.value !== renderedTooltip) {
    statusItem.tooltip = tooltip;
    renderedTooltip = tooltip.value;
  }
}

function showPercentage() {
  return vscode.workspace.getConfiguration(CONFIG_SECTION).get("showPercentage", true);
}

// The icon, followed by the percentage unless the showPercentage setting is off
// The icon comes from icons/usage-meter.woff2, registered under "contributes.icons" in package.json
function statusText(icon = "$(usage-meter-asterisk)", value) {
  if (!showPercentage()) {
    return icon;
  }
  return `${icon} ${value ?? (lastLimits !== undefined ? percent(lastLimits?.five_hour) : "?")}`;
}

// showSpinner is true only when you click Refresh; the automatic refresh runs silently
async function refreshStatusBar(showSpinner) {
  if (showSpinner) {
    // The text keeps the same width while loading, so the open popup doesn't jump to a new position
    render(statusText("$(sync~spin)", lastLimits !== undefined ? undefined : "…"));
  }
  try {
    lastLimits = await readUsageOnce();
    render(statusText(), buildTooltip());
  } catch (error) {
    // The old numbers stay, and the popup shows the error above them
    render(statusText(), buildTooltip(error.message));
    throw error;
  }
}

function startTimer() {
  clearInterval(refreshTimer);
  const minutes = vscode.workspace.getConfiguration(CONFIG_SECTION).get("refreshMinutes", 1);
  if (minutes > 0) {
    refreshTimer = setInterval(() => refreshStatusBar(false).catch(() => {}), minutes * 60 * 1000);
  }
}

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.name = "Usage Meter for Claude Code";
  // No click command: a click can't open the popup (VS Code closes it on mouse-down,
  // and the click-to-toggle command is available only to VS Code's own status bar items)
  render(statusText(undefined, "…"), buildTooltip());
  statusItem.show();

  context.subscriptions.push(
    statusItem,
    vscode.commands.registerCommand(REFRESH_COMMAND, () =>
      refreshStatusBar(true).catch((error) => vscode.window.showErrorMessage(`Could not read Claude usage: ${error.message}`))
    ),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(`${CONFIG_SECTION}.refreshMinutes`)) {
        startTimer();
      }
      // Shows or hides the percentage at once, without reading the usage again
      if (event.affectsConfiguration(`${CONFIG_SECTION}.showPercentage`)) {
        render(lastLimits !== undefined ? statusText() : statusText(undefined, "…"));
      }
    }),
    { dispose: () => clearInterval(refreshTimer) }
  );

  refreshStatusBar(false).catch(() => {});
  startTimer();
}

function deactivate() {
  clearInterval(refreshTimer);
}

module.exports = { activate, deactivate };
