import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "./config.js";

export interface ChangeItem {
  path: string;
  summary: string;
}

export function appendChangelog(
  cfg: AppConfig,
  title: string,
  summary: string,
  changedPaths: string[] = [],
  timestamp = new Date().toISOString(),
  changes: ChangeItem[] = [],
  extraLines: string[] = []
): void {
  const lines = [`[${timestamp}] ${title}`];
  for (const extra of extraLines) {
    const cleanExtra = extra.replace(/\s*\r?\n\s*/g, " ").trim();
    if (cleanExtra) {
      lines.push(cleanExtra);
    }
  }
  if (changes.length > 0) {
    for (const item of changes) {
      const cleanSummary =
        item.summary.replace(/\s*\r?\n\s*/g, " ").trim() || "已更新长期摘要";
      lines.push(`- ${item.path}: ${cleanSummary}`);
    }
  } else {
    if (summary.trim()) {
      lines.push(summary);
    }
    if (changedPaths.length > 0) {
      lines.push(`Files: ${changedPaths.join(", ")}`);
    }
  }
  const logEntry = `${lines.join("\n")}\n\n`;

  fs.mkdirSync(cfg.stateDir, { recursive: true });
  fs.appendFileSync(path.join(cfg.stateDir, "changelog.log"), logEntry, "utf8");
}

export async function notifyChange(
  cfg: AppConfig,
  title: string,
  summary: string,
  changedPaths: string[],
  changes: ChangeItem[] = [],
  extraLines: string[] = []
): Promise<void> {
  const timestamp = new Date().toISOString();
  appendChangelog(cfg, title, summary, changedPaths, timestamp, changes, extraLines);

  // Optional webhook (WeCom / Feishu / Bark / ntfy / custom endpoint)
  if (cfg.notifyWebhookUrl) {
    try {
      await fetch(cfg.notifyWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          summary,
          changedPaths,
          changes,
          timestamp,
        }),
      });
    } catch {
      // Do not fail consolidation if notification webhook is unreachable
    }
  }

  // On Windows desktop, also emit a lightweight non-blocking toast / balloon notice
  if (process.platform === "win32" && !process.env.CI) {
    const safeTitle = title.replace(/['"`]/g, " ");
    const cleanSummary = summary.replace(/\s*\r?\n\s*/g, " ").trim();
    const compactSummary =
      cleanSummary.length > 180
        ? `${cleanSummary.slice(0, 179)}…`
        : cleanSummary;
    const safeMsg = `${compactSummary} (${changedPaths.length} files)`.replace(/['"`]/g, " ");
    const ps = `
      Add-Type -AssemblyName System.Windows.Forms
      $n = New-Object System.Windows.Forms.NotifyIcon
      $n.Icon = [System.Drawing.SystemIcons]::Information
      $n.BalloonTipTitle = '${safeTitle}'
      $n.BalloonTipText = '${safeMsg}'
      $n.Visible = $true
      $n.ShowBalloonTip(5000)
      Start-Sleep -Milliseconds 1500
      $n.Dispose()
    `;
    execFile("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], () => {
      // best-effort notification
    });
  }
}
