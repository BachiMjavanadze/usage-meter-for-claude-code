const vscode = require("vscode");
const path = require("path");
const fs = require("fs");
const os = require("os");

const CONFIG_SECTION = "usageMeterForClaudeCode";
const READ_TIMEOUT_MS = 30000;
const REFRESH_INTERVAL_MS = 60 * 1000;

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

// The SDK is an ES module, so a CommonJS extension loads it with import()
function loadSdk() {
  return import("@anthropic-ai/claude-agent-sdk");
}

// Starts a Claude Code process that never receives a prompt (so no tokens are used),
// asks it one question with read(q), and stops the process
async function withClaude(extraOptions, read) {
  const { query } = await loadSdk();
  const abort = new AbortController();

  // A prompt stream that never sends a message
  async function* noPrompt() {
    await new Promise((resolve) => abort.signal.addEventListener("abort", resolve));
  }

  const q = query({
    prompt: noPrompt(),
    options: {
      abortController: abort,
      pathToClaudeCodeExecutable: findClaudeBinary(),
      // Nothing is written to ~/.claude/projects, so these reads never show up as chats
      persistSession: false,
      ...extraOptions,
    },
  });

  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error("Timed out after 30 seconds")), READ_TIMEOUT_MS);
  });

  try {
    return await Promise.race([read(q), timeout]);
  } finally {
    clearTimeout(timeoutId);
    abort.abort();
  }
}

// Reads the usage limits.
// Warning: this SDK method is experimental and can change in any SDK update.
async function readLimits() {
  const usage = await withClaude({}, (q) =>
    q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })
  );
  // Shape: { five_hour: { utilization, resets_at }, seven_day: { utilization, resets_at } }
  return usage?.rate_limits ?? null;
}

function samePath(a, b) {
  const normalize = (p) => {
    const resolved = path.resolve(p);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(a) === normalize(b);
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user
    return error.code === "EPERM";
  }
}

// --- Which chat is on screen ---
// VS Code has no API for this, and Claude Code doesn't share it, so it's found from Claude Code's own files.
// None of them is a documented API: when one can't be read, the next rule is used, down to
// "the open chat you last wrote in". A closed chat is never used.

// Each running Claude Code chat writes <this folder>/<pid>.json with its sessionId, folder and updatedAt
// (changed when the chat is opened, and when it starts or stops answering)
function sessionsFolder() {
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  return path.join(configDir, "sessions");
}

// sessionId → when you last sent a message in that chat (seen as its status turning "busy").
// Only your messages count: Claude finishing an answer in another chat must not make that chat "active".
const lastMessageAt = new Map();

// The running Claude Code chats in this folder: a Map of sessionId → when you last opened it or wrote in it
function readOpenChats(folder) {
  const open = new Map();
  const sessionsDir = sessionsFolder();
  let names;
  try {
    names = fs.readdirSync(sessionsDir).filter((name) => /^\d+\.json$/.test(name));
  } catch {
    return open;
  }
  for (const name of names) {
    try {
      const chat = JSON.parse(fs.readFileSync(path.join(sessionsDir, name), "utf8"));
      // Programs that use the Agent SDK, such as this extension's own short reads, write entrypoint "sdk-…"
      if (
        chat.kind !== "interactive" ||
        String(chat.entrypoint).startsWith("sdk") ||
        !chat.sessionId ||
        !chat.cwd ||
        !samePath(chat.cwd, folder) ||
        !isRunning(chat.pid)
      ) {
        continue;
      }
      // statusUpdatedAt of a "busy" chat is when it started answering: when you sent the message
      if (chat.status === "busy" && chat.statusUpdatedAt > (lastMessageAt.get(chat.sessionId) ?? 0)) {
        lastMessageAt.set(chat.sessionId, chat.statusUpdatedAt);
      }
      // startedAt: when the chat was opened
      const lastActive = Math.max(lastMessageAt.get(chat.sessionId) ?? 0, chat.startedAt || 0);
      open.set(chat.sessionId, Math.max(open.get(chat.sessionId) ?? 0, lastActive));
    } catch {
      // A file being written right now, or a format change: skip it
    }
  }
  return open;
}

// VS Code's storage folder for this workspace; its state.vscdb holds what Claude Code saves
let storageDir;

// What Claude Code saves for this folder in state.vscdb (an SQLite file that VS Code updates within a second):
// sidebarChatSession: the chat in the side panel; panelTabSessions: [{ sessionId, title }] for chats in editor tabs,
// where title is the tab's label
function readClaudeState() {
  if (!storageDir) {
    return undefined;
  }
  let db;
  try {
    // Built into the Node.js that runs VS Code extensions
    const { DatabaseSync } = require("node:sqlite");
    db = new DatabaseSync(path.join(storageDir, "state.vscdb"), { readOnly: true });
    const row = db.prepare("SELECT value FROM ItemTable WHERE lower(key) = 'anthropic.claude-code'").get();
    return row ? JSON.parse(row.value) : undefined;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

// The Claude Code chat tab you last clicked: { label, at }. at is 0 when it was already active at start.
let lastChatTab;
let activeChatTabLabel;
// The chat in the side panel and when you switched to it: { sessionId, at }
let lastSidebarChat;

function isChatTab(tab) {
  return tab?.input instanceof vscode.TabInputWebview && tab.input.viewType.includes("claudeVSCodePanel");
}

// Notes when a Claude Code chat tab becomes the active tab. Returns true when that changed.
function noteActiveTab(at = Date.now()) {
  const tab = vscode.window.tabGroups.activeTabGroup?.activeTab;
  const label = isChatTab(tab) ? tab.label : undefined;
  const changed = label !== activeChatTabLabel;
  activeChatTabLabel = label;
  if (label && changed) {
    lastChatTab = { label, at };
  }
  return changed;
}

function noteSidebarChat(sessionId) {
  if (sessionId && sessionId !== lastSidebarChat?.sessionId) {
    // The first value seen at start gets 0: it wasn't a switch you just made
    lastSidebarChat = { sessionId, at: lastSidebarChat ? Date.now() : 0 };
  }
}

// Returns the session id of the chat on screen, or undefined when no chat is open in this folder
function findChatOnScreen(folder) {
  const open = readOpenChats(folder);
  if (open.size === 0) {
    return undefined;
  }
  const state = readClaudeState();
  noteSidebarChat(state?.sidebarChatSession);
  const latest = (sessionIds) => sessionIds.reduce((a, b) => (!a || open.get(b) > open.get(a) ? b : a), undefined);

  const candidates = [];
  if (lastChatTab && Array.isArray(state?.panelTabSessions)) {
    // Two tabs can have the same label (for example, two new chats): then the one of them you last wrote in
    const matches = state.panelTabSessions
      .filter((tab) => tab?.title === lastChatTab.label && open.has(tab.sessionId))
      .map((tab) => tab.sessionId);
    const sessionId = latest(matches);
    if (sessionId) {
      candidates.push({ sessionId, at: Math.max(lastChatTab.at, open.get(sessionId)) });
    }
  }
  const sidebar = state?.sidebarChatSession;
  if (sidebar && open.has(sidebar)) {
    candidates.push({ sessionId: sidebar, at: Math.max(lastSidebarChat?.at ?? 0, open.get(sidebar)) });
  }
  if (candidates.length > 0) {
    // A tab and the side panel: the one you clicked (or wrote in) last
    return candidates.reduce((a, b) => (b.at > a.at ? b : a)).sessionId;
  }
  return latest([...open.keys()]);
}

// Reads the context window of a chat: the numbers Claude Code shows with /context
async function readContext(folder, sessionId) {
  const { getSessionInfo } = await loadSdk();
  const info = await getSessionInfo(sessionId, { dir: folder }).catch(() => undefined);
  if (!info) {
    // A new chat has no saved messages yet, so Claude Code can't load it
    return { sessionId, empty: true };
  }
  // 'summary' answers from the last response's usage, without token-count API calls
  const usage = await withClaude({ resume: sessionId, cwd: folder }, (q) => q.getContextUsage({ detail: "summary" }));
  return { sessionId, usage, title: info.customTitle || info.summary };
}

// Only one read of the limits runs at a time, because each read starts a Claude Code process
function readLimitsOnce() {
  if (!readInFlight) {
    readInFlight = readLimits().finally(() => {
      readInFlight = undefined;
    });
  }
  return readInFlight;
}

const REFRESH_COMMAND = "usage-meter-for-claude-code.refresh";
const BAR_WIDTH = 20;

let lastLimits;
let lastLimitsError;
// undefined: not read yet (or loading another chat); null: no chat open in this folder;
// otherwise { sessionId, usage: Claude Code's /context data, title: the chat's title },
// or { sessionId, empty: true } for a chat without messages
let lastContext;
let contextError;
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

// For example, 950 → "950", 45600 → "45.6k", 400000 → "400k", 1000000 → "1M"
function formatTokens(tokens) {
  const short = (value, unit) => `${Number(value.toFixed(1))}${unit}`;
  if (tokens >= 1e6) {
    return short(tokens / 1e6, "M");
  }
  if (tokens >= 1000) {
    return short(tokens / 1000, "k");
  }
  return String(Math.round(tokens));
}

// The numbers are shown as Claude Code reports them; rawMaxTokens is the window /context measures against
function appendContextSection(md) {
  md.appendMarkdown("**Context window**");
  if (lastContext?.title) {
    md.appendMarkdown("\n\n");
    // appendText escapes markdown, because the chat title is text you typed
    md.appendText(lastContext.title);
  }
  md.appendMarkdown("\n\n");

  if (lastContext === undefined && !contextError) {
    md.appendMarkdown("Loading…");
    return;
  }
  if (lastContext === null) {
    md.appendMarkdown("No chat open in this folder");
    return;
  }
  if (lastContext?.empty) {
    md.appendMarkdown("No messages in this chat yet");
    return;
  }
  const usage = lastContext?.usage;
  const max = usage?.rawMaxTokens ?? usage?.maxTokens;
  if (!usage || !Number.isFinite(usage.percentage) || !Number.isFinite(max)) {
    md.appendMarkdown("No data");
    return;
  }
  md.appendMarkdown(
    [
      `**${Math.round(usage.percentage)}%** (${formatTokens(usage.totalTokens)}/${formatTokens(max)})`,
      `\`${bar(usage.percentage)}\``,
    ].join("\n\n")
  );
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

  md.appendMarkdown("\n\n---\n\n");
  appendContextSection(md);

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

function workspaceFolder() {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

// Counts context reads, so only the newest one is shown: a slow read of a chat you already left
// can't replace the chat you switched to
let contextReadCount = 0;
// The chat the newest context read is for (undefined: no chat open)
let targetChatId;

// Reads the context window of the chat on screen. On an error the old numbers of that chat stay
// (a different chat shows "No data").
async function refreshContext() {
  const count = ++contextReadCount;
  const folder = workspaceFolder();
  const sessionId = folder ? findChatOnScreen(folder) : undefined;
  targetChatId = sessionId;
  if (sessionId && sessionId !== lastContext?.sessionId) {
    // Another chat: "Loading…" instead of the numbers of the chat you left
    lastContext = undefined;
    contextError = undefined;
    render(statusText(), buildTooltip(lastLimitsError));
  }
  try {
    const value = sessionId ? await readContext(folder, sessionId) : null;
    if (count === contextReadCount) {
      lastContext = value;
      contextError = undefined;
    }
  } catch (error) {
    if (count === contextReadCount) {
      contextError = error;
    }
  }
  if (count === contextReadCount) {
    render(statusText(), buildTooltip(lastLimitsError));
  }
}

async function refreshLimits() {
  try {
    lastLimits = await readLimitsOnce();
    lastLimitsError = undefined;
  } catch (error) {
    // The old numbers stay, and the popup shows the error above them
    lastLimitsError = error?.message ?? String(error);
  }
  render(statusText(), buildTooltip(lastLimitsError));
}

// Runs at start and then every minute, silently, and when you click Refresh, with a spinning icon
async function refreshStatusBar(showSpinner) {
  if (showSpinner) {
    // The text keeps the same width while loading, so the open popup doesn't jump to a new position
    render(statusText("$(sync~spin)", lastLimits !== undefined ? undefined : "…"));
  }
  await Promise.all([refreshLimits(), refreshContext()]);
}

// Called when you may have switched chats (a tab, the side panel, a chat opened or closed).
// Reads the context window at once, but only when the chat on screen is now a different one.
let switchTimer;
function onPossibleChatSwitch() {
  clearTimeout(switchTimer);
  // Waits until the burst of file changes that one switch makes is over
  switchTimer = setTimeout(() => {
    const folder = workspaceFolder();
    const sessionId = folder ? findChatOnScreen(folder) : undefined;
    // Compared with the chat of the newest read, not the shown one: the extension's own reads also
    // change ~/.claude/sessions, and must not start new reads of the same chat
    if (sessionId !== targetChatId) {
      refreshContext().catch(() => {});
    }
  }, 300);
}

// Watches a folder for changes; a folder that can't be watched is skipped (the minute timer still runs)
function watchFolder(folder, onChange) {
  try {
    const watcher = fs.watch(folder, (_event, fileName) => onChange(fileName));
    watcher.on("error", () => {});
    return { dispose: () => watcher.close() };
  } catch {
    return { dispose: () => {} };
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

  // context.storageUri is this extension's folder inside VS Code's storage folder for this workspace
  storageDir = context.storageUri ? path.dirname(context.storageUri.fsPath) : undefined;
  // A chat tab that is already active at start counts, but not as a click you just made.
  // When the focused tab group shows no chat, a chat shown in another tab group counts.
  noteActiveTab(0);
  if (!lastChatTab) {
    const shownChatTab = vscode.window.tabGroups.all.map((group) => group.activeTab).find(isChatTab);
    if (shownChatTab) {
      lastChatTab = { label: shownChatTab.label, at: 0 };
    }
  }

  context.subscriptions.push(
    // A click on a tab, in another tab group, or a tab opened, closed or renamed
    vscode.window.tabGroups.onDidChangeTabs(() => noteActiveTab() && onPossibleChatSwitch()),
    vscode.window.tabGroups.onDidChangeTabGroups(() => noteActiveTab() && onPossibleChatSwitch()),
    // Claude Code saves the side panel's chat and the chat tabs in state.vscdb
    ...(storageDir
      ? [watchFolder(storageDir, (fileName) => (!fileName || fileName.startsWith("state.vscdb")) && onPossibleChatSwitch())]
      : []),
    // A chat opened, closed, or written in. The files are read at once, not after the 300 ms wait,
    // so a short "busy" (a message with a quick answer) is still seen.
    watchFolder(sessionsFolder(), () => {
      const folder = workspaceFolder();
      if (folder) {
        readOpenChats(folder);
      }
      onPossibleChatSwitch();
    }),
    { dispose: () => clearTimeout(switchTimer) }
  );

  context.subscriptions.push(
    statusItem,
    vscode.commands.registerCommand(REFRESH_COMMAND, async () => {
      await refreshStatusBar(true);
      if (lastLimitsError) {
        vscode.window.showErrorMessage(`Could not read Claude usage: ${lastLimitsError}`);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      // Shows or hides the percentage at once, without reading the usage again
      if (event.affectsConfiguration(`${CONFIG_SECTION}.showPercentage`)) {
        render(lastLimits !== undefined ? statusText() : statusText(undefined, "…"));
      }
    }),
    { dispose: () => clearInterval(refreshTimer) }
  );

  refreshStatusBar().catch(() => {});
  refreshTimer = setInterval(() => refreshStatusBar().catch(() => {}), REFRESH_INTERVAL_MS);
}

function deactivate() {
  clearInterval(refreshTimer);
}

module.exports = { activate, deactivate };
