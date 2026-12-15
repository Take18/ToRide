import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import type { AgentUsageUpdate, ContextInfo } from '../../../src/types/ipc'
import type { LocalHttpServer } from './LocalHttpServer'

export type PrInfo = { taskId: string; prUrl: string; prNumber: number }

const STATUSLINE_FILE = path.join(homedir(), '.claude', 'statusline.sh')
const CLAUDE_SETTINGS_FILE = path.join(homedir(), '.claude', 'settings.json')
const APP_MARKER = 'ToRide'
const LEGACY_MARKERS = ['Claude Task Manager']

const STATUSLINE_CONTENT = `#!/bin/sh
# ${APP_MARKER} - Status Line
# このファイルは ToRide アプリが自動生成しました。
# アプリの設定画面から管理できます。
INPUT=$(cat)
PORT_FILE="$HOME/.toride/port"
TASK_ID="\${TORIDE_TASK_ID:-$CLAUDE_TASK_ID}"
if [ -z "$TASK_ID" ] || [ ! -f "$PORT_FILE" ]; then
  exit 0
fi
PORT=$(cat "$PORT_FILE")
curl -s --max-time 2 -X POST "http://127.0.0.1:$PORT/context-update" \\
  -H "Content-Type: application/json" \\
  -d "{\\"taskId\\":\\"$TASK_ID\\",\\"data\\":$INPUT}" > /dev/null 2>&1 || true
`

function numberOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

type ClaudeSettings = { statusLine?: unknown; [key: string]: unknown }

export class ContextLineService {
  private contextCallbacks = new Set<(info: ContextInfo) => void>()
  private prCallbacks = new Set<(info: PrInfo) => void>()
  private usageCallbacks = new Set<(usage: AgentUsageUpdate) => void>()

  constructor(localServer: LocalHttpServer) {
    localServer.addRoute('/context-update', (body, res) => {
      try {
        const { taskId, data } = JSON.parse(body) as {
          taskId?: string
          data?: {
            session_id?: string
            model?: { id?: string }
            context_window?: {
              used_percentage?: number
              context_window_size?: number
              total_input_tokens?: number
              total_output_tokens?: number
            }
            cost?: { total_cost_usd?: number; total_api_duration_ms?: number }
            pr?: { url?: string; number?: number }
          }
        }

        if (taskId) {
          const cw = data?.context_window
          if (cw?.context_window_size && cw.used_percentage != null) {
            const limit = cw.context_window_size
            const used = Math.round((cw.used_percentage / 100) * limit)
            for (const cb of this.contextCallbacks) cb({ taskId, used, limit })
          }

          const pr = data?.pr
          if (pr?.url && pr?.number) {
            for (const cb of this.prCallbacks) cb({ taskId, prUrl: pr.url, prNumber: pr.number })
          }

          // 推定費用と API 待ち時間はセッションの累計。施策レポートでセッションごとに最新値で置き換える
          if (data?.session_id) {
            const usage: AgentUsageUpdate = {
              taskId,
              agent: 'claude',
              sessionKey: data.session_id,
              model: data.model?.id,
              costUsd: numberOrNull(data.cost?.total_cost_usd),
              activeMs: numberOrNull(data.cost?.total_api_duration_ms),
              inputTokens: numberOrNull(cw?.total_input_tokens),
              outputTokens: numberOrNull(cw?.total_output_tokens),
              resetAware: true,
            }
            for (const cb of this.usageCallbacks) {
              try {
                cb(usage)
              } catch (e) {
                console.error('[ContextLineService] usage callback failed:', e)
              }
            }
          }
        }

        res.writeHead(200)
        res.end('ok')
      } catch {
        res.writeHead(400)
        res.end('bad request')
      }
    })
  }

  onContextUpdate(cb: (info: ContextInfo) => void): () => void {
    this.contextCallbacks.add(cb)
    return () => this.contextCallbacks.delete(cb)
  }

  onUsage(cb: (usage: AgentUsageUpdate) => void): () => void {
    this.usageCallbacks.add(cb)
    return () => this.usageCallbacks.delete(cb)
  }

  onPrDetected(cb: (info: PrInfo) => void): () => void {
    this.prCallbacks.add(cb)
    return () => this.prCallbacks.delete(cb)
  }

  private isManagedFile(content: string): boolean {
    return content.includes(APP_MARKER) || LEGACY_MARKERS.some((m) => content.includes(m))
  }

  installStatusLine(): { success: boolean; error?: string } {
    try {
      if (fs.existsSync(STATUSLINE_FILE)) {
        const existing = fs.readFileSync(STATUSLINE_FILE, 'utf-8')
        if (!this.isManagedFile(existing)) {
          return {
            success: false,
            error: `${STATUSLINE_FILE} に既存の statusline.sh が存在します。手動でバックアップしてから再実行してください。`
          }
        }
      }
      fs.mkdirSync(path.dirname(STATUSLINE_FILE), { recursive: true })
      fs.writeFileSync(STATUSLINE_FILE, STATUSLINE_CONTENT, { encoding: 'utf-8', mode: 0o755 })

      const settings = this.readClaudeSettings()
      if (!this.isRegisteredInSettings(settings)) {
        settings.statusLine = { type: 'command', command: STATUSLINE_FILE }
        fs.mkdirSync(path.dirname(CLAUDE_SETTINGS_FILE), { recursive: true })
        fs.writeFileSync(CLAUDE_SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf-8')
      }

      return { success: true }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  }

  uninstallStatusLine(): { success: boolean; error?: string } {
    try {
      if (fs.existsSync(STATUSLINE_FILE)) {
        const existing = fs.readFileSync(STATUSLINE_FILE, 'utf-8')
        if (!this.isManagedFile(existing)) {
          return {
            success: false,
            error: `${STATUSLINE_FILE} はこのアプリが管理するファイルではないため削除できません。`
          }
        }
        fs.unlinkSync(STATUSLINE_FILE)
      }

      const settings = this.readClaudeSettings()
      if (this.isRegisteredInSettings(settings)) {
        delete settings.statusLine
        fs.writeFileSync(CLAUDE_SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf-8')
      }

      return { success: true }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  }

  getStatusLineStatus(): { installed: boolean; path: string; managedByApp: boolean; registeredInSettings: boolean } {
    const exists = fs.existsSync(STATUSLINE_FILE)
    let managedByApp = false
    if (exists) {
      try {
        const content = fs.readFileSync(STATUSLINE_FILE, 'utf-8')
        managedByApp = this.isManagedFile(content)
      } catch {
        // ignore
      }
    }
    const settings = this.readClaudeSettings()
    const registeredInSettings = this.isRegisteredInSettings(settings)
    return { installed: exists, path: STATUSLINE_FILE, managedByApp, registeredInSettings }
  }

  private readClaudeSettings(): ClaudeSettings {
    try {
      const content = fs.readFileSync(CLAUDE_SETTINGS_FILE, 'utf-8')
      return JSON.parse(content) as ClaudeSettings
    } catch {
      return {}
    }
  }

  private isRegisteredInSettings(settings: ClaudeSettings): boolean {
    const sl = settings.statusLine as { command?: string } | undefined
    return sl?.command === STATUSLINE_FILE
  }
}
