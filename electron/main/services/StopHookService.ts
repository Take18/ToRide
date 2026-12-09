import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import type { LocalHttpServer } from './LocalHttpServer'

const HOOK_INSTALL_DIR = path.join(homedir(), '.claude', 'hooks')
const HOOK_FILE = path.join(HOOK_INSTALL_DIR, 'stop.sh')
const ASK_HOOK_FILE = path.join(HOOK_INSTALL_DIR, 'toride-ask-user-question.sh')
const ASK_HOOK_MATCHER = 'AskUserQuestion'
const CLAUDE_SETTINGS_FILE = path.join(homedir(), '.claude', 'settings.json')

const LEGACY_MARKERS = ['Claude Task Manager']

// 受信箱（send_to_task）に対応した stop.sh の目印。古い stop.sh は応答を捨てるので、メッセージが届かない
export const HOOK_MAILBOX_MARKER = 'toride-mailbox-v1'

const HOOK_CONTENT = `#!/bin/sh
# ToRide - Stop Hook (${HOOK_MAILBOX_MARKER})
# このファイルは ToRide アプリが自動生成しました。
# アプリの設定画面から管理できます。
PORT_FILE="$HOME/.toride/port"
TASK_ID="\${TORIDE_TASK_ID:-$CLAUDE_TASK_ID}"
if [ -z "$TASK_ID" ] || [ ! -f "$PORT_FILE" ]; then
  exit 0
fi
PORT=$(cat "$PORT_FILE")
# deliver: 受信箱にメッセージがあれば、ToRide は {"decision":"block",...} を返す。
# stdout に出すと claude は止まらず、reason をメッセージとして次のターンに進む
RESP=$(curl -s --max-time 5 -X POST "http://127.0.0.1:$PORT/task-done" \\
  -H "Content-Type: application/json" \\
  -d "{\\"taskId\\":\\"$TASK_ID\\",\\"deliver\\":true}") || exit 0
case "$RESP" in
  "{"*) printf '%s\\n' "$RESP" ;;
esac
exit 0
`

// AskUserQuestion の直前に呼ばれる PreToolUse hook。stdin（hook の入力 JSON）をそのまま ToRide に送る。
// stdout に何か出すと許可判定に影響するので、curl の出力は捨てて何も返さない
const ASK_HOOK_CONTENT = `#!/bin/sh
# ToRide - AskUserQuestion Hook
# このファイルは ToRide アプリが自動生成しました。
# アプリの設定画面から管理できます。
INPUT=$(cat)
PORT_FILE="$HOME/.toride/port"
TASK_ID="\${TORIDE_TASK_ID:-$CLAUDE_TASK_ID}"
if [ -z "$TASK_ID" ] || [ -z "$INPUT" ] || [ ! -f "$PORT_FILE" ]; then
  exit 0
fi
PORT=$(cat "$PORT_FILE")
curl -s --max-time 2 -X POST "http://127.0.0.1:$PORT/ask-user-question" \\
  -H "Content-Type: application/json" \\
  -d "{\\"taskId\\":\\"$TASK_ID\\",\\"data\\":$INPUT}" > /dev/null 2>&1
exit 0
`

export type AskUserQuestionEvent = {
  taskId: string
  /** 1問目の質問文（取れなければ undefined） */
  question?: string
  /** 質問の数 */
  count: number
}

// ~/.claude/settings.json の hooks エントリ型
type HookEntry = { type: string; command: string }
type HookMatcher = { matcher?: string; hooks: HookEntry[] }
type ClaudeSettings = { hooks?: { Stop?: HookMatcher[]; PreToolUse?: HookMatcher[] }; [key: string]: unknown }

export class StopHookService {
  // 1タスクに複数の購読者がいる（タスク完了通知 / SessionRotationService の idle 検知）ため Set で持つ
  private callbacks = new Map<string, Set<() => void>>()
  private deliverer: ((taskId: string) => string | null) | null = null
  private askCallbacks = new Set<(event: AskUserQuestionEvent) => void>()

  constructor(localServer: LocalHttpServer) {
    localServer.addRoute('/ask-user-question', (body, res) => {
      try {
        const { taskId, data } = JSON.parse(body) as {
          taskId?: string
          data?: { tool_input?: { questions?: Array<{ question?: unknown }> } }
        }
        if (taskId) {
          const questions = Array.isArray(data?.tool_input?.questions) ? data.tool_input.questions : []
          const first = questions[0]?.question
          const event: AskUserQuestionEvent = {
            taskId,
            question: typeof first === 'string' ? first : undefined,
            count: questions.length,
          }
          for (const cb of [...this.askCallbacks]) {
            try {
              cb(event)
            } catch (e) {
              console.error('[StopHookService] ask callback failed:', e)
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

    localServer.addRoute('/task-done', (body, res) => {
      try {
        const { taskId, deliver } = JSON.parse(body) as { taskId?: string; deliver?: boolean }
        // 受信箱を渡せたら claude はターンを続けるので、完了通知・idle 検知の購読者には知らせない
        const response = taskId && deliver ? this.deliverer?.(taskId) ?? null : null
        if (response) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(response)
          return
        }
        if (taskId) {
          // ターン終了のたびに通知するため、コールバックは削除せず維持する
          // （削除は removeTaskCallback / 購読解除関数に任せる）
          const cbs = this.callbacks.get(taskId)
          if (cbs) {
            // 実行中に購読解除されても走査が壊れないようコピーしてから回す
            for (const cb of [...cbs]) {
              try {
                cb()
              } catch (e) {
                console.error('[StopHookService] callback failed:', e)
              }
            }
          }
        }
        res.writeHead(200)
        // 新しい stop.sh は応答を stdout に流すので、渡すものがなければ空で返す
        res.end(deliver ? '' : 'ok')
      } catch {
        res.writeHead(400)
        res.end('bad request')
      }
    })
  }

  /**
   * Stop hook の応答で渡すものを返す関数を登録する（TaskMessageService）。
   * 文字列を返すと、それを hook の stdout として返して購読者は呼ばない
   */
  setDeliverer(fn: (taskId: string) => string | null): void {
    this.deliverer = fn
  }

  /** Claude が AskUserQuestion で質問しようとしたときの購読を登録し、解除用の関数を返す */
  onAskUserQuestion(cb: (event: AskUserQuestionEvent) => void): () => void {
    this.askCallbacks.add(cb)
    return () => this.askCallbacks.delete(cb)
  }

  /** インストール済みの stop.sh が受信箱に対応しているか */
  supportsMailbox(): boolean {
    try {
      return fs.readFileSync(HOOK_FILE, 'utf-8').includes(HOOK_MAILBOX_MARKER)
    } catch {
      return false
    }
  }

  /** 購読を登録し、解除用の関数を返す（ContextLineService.onContextUpdate と同じ規約） */
  onTaskComplete(taskId: string, cb: () => void): () => void {
    let set = this.callbacks.get(taskId)
    if (!set) {
      set = new Set()
      this.callbacks.set(taskId, set)
    }
    set.add(cb)
    return () => {
      const current = this.callbacks.get(taskId)
      if (!current) return
      current.delete(cb)
      if (current.size === 0) this.callbacks.delete(taskId)
    }
  }

  /** 当該タスクの購読をすべて破棄する（ターミナル kill 時など） */
  removeTaskCallback(taskId: string): void {
    this.callbacks.delete(taskId)
  }

  // ~/.claude/settings.json を読み込む（なければ空オブジェクト）
  private readClaudeSettings(): ClaudeSettings {
    try {
      const content = fs.readFileSync(CLAUDE_SETTINGS_FILE, 'utf-8')
      return JSON.parse(content) as ClaudeSettings
    } catch {
      return {}
    }
  }

  // settings.json の hooks.Stop に HOOK_FILE が登録されているか
  private isRegisteredInSettings(settings: ClaudeSettings): boolean {
    return (settings.hooks?.Stop ?? []).some((m) =>
      m.hooks.some((h) => h.command === HOOK_FILE)
    )
  }

  // settings.json の hooks.PreToolUse に ASK_HOOK_FILE が登録されているか
  private isAskHookRegistered(settings: ClaudeSettings): boolean {
    return (settings.hooks?.PreToolUse ?? []).some((m) =>
      m.hooks.some((h) => h.command === ASK_HOOK_FILE)
    )
  }

  private isAskHookInstalled(settings: ClaudeSettings): boolean {
    return fs.existsSync(ASK_HOOK_FILE) && this.isAskHookRegistered(settings)
  }

  private isManagedFile(content: string): boolean {
    return content.includes('ToRide') || LEGACY_MARKERS.some((m) => content.includes(m))
  }

  installHook(): { success: boolean; error?: string } {
    try {
      // stop.sh の書き込み
      if (fs.existsSync(HOOK_FILE)) {
        const existing = fs.readFileSync(HOOK_FILE, 'utf-8')
        if (!this.isManagedFile(existing)) {
          return {
            success: false,
            error: `${HOOK_FILE} に既存の stop.sh が存在します。手動でバックアップしてから再実行してください。`
          }
        }
      }
      fs.mkdirSync(HOOK_INSTALL_DIR, { recursive: true })
      fs.writeFileSync(HOOK_FILE, HOOK_CONTENT, { encoding: 'utf-8', mode: 0o755 })
      fs.writeFileSync(ASK_HOOK_FILE, ASK_HOOK_CONTENT, { encoding: 'utf-8', mode: 0o755 })

      // ~/.claude/settings.json に hooks.Stop / hooks.PreToolUse エントリを追加
      const settings = this.readClaudeSettings()
      let changed = false
      if (!this.isRegisteredInSettings(settings)) {
        if (!settings.hooks) settings.hooks = {}
        if (!settings.hooks.Stop) settings.hooks.Stop = []
        settings.hooks.Stop.push({ matcher: '', hooks: [{ type: 'command', command: HOOK_FILE }] })
        changed = true
      }
      if (!this.isAskHookRegistered(settings)) {
        if (!settings.hooks) settings.hooks = {}
        if (!settings.hooks.PreToolUse) settings.hooks.PreToolUse = []
        settings.hooks.PreToolUse.push({ matcher: ASK_HOOK_MATCHER, hooks: [{ type: 'command', command: ASK_HOOK_FILE }] })
        changed = true
      }
      if (changed) {
        fs.mkdirSync(path.dirname(CLAUDE_SETTINGS_FILE), { recursive: true })
        fs.writeFileSync(CLAUDE_SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf-8')
      }

      return { success: true }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  }

  uninstallHook(): { success: boolean; error?: string } {
    try {
      // stop.sh の削除
      if (fs.existsSync(HOOK_FILE)) {
        const existing = fs.readFileSync(HOOK_FILE, 'utf-8')
        if (!this.isManagedFile(existing)) {
          return {
            success: false,
            error: `${HOOK_FILE} はこのアプリが管理するファイルではないため削除できません。`
          }
        }
        fs.unlinkSync(HOOK_FILE)
      }
      if (fs.existsSync(ASK_HOOK_FILE)) fs.unlinkSync(ASK_HOOK_FILE)

      // ~/.claude/settings.json から hooks.Stop / hooks.PreToolUse エントリを削除
      const settings = this.readClaudeSettings()
      if (settings.hooks) {
        const hooks = settings.hooks
        const strip = (key: 'Stop' | 'PreToolUse', command: string) => {
          const list = hooks[key]
          if (!list) return
          hooks[key] = list
            .map((m) => ({ ...m, hooks: m.hooks.filter((h) => h.command !== command) }))
            .filter((m) => m.hooks.length > 0)
          if (hooks[key]!.length === 0) delete hooks[key]
        }
        strip('Stop', HOOK_FILE)
        strip('PreToolUse', ASK_HOOK_FILE)
        if (Object.keys(hooks).length === 0) delete settings.hooks
        fs.writeFileSync(CLAUDE_SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf-8')
      }

      return { success: true }
    } catch (e) {
      return { success: false, error: (e as Error).message }
    }
  }

  getHookStatus(): { installed: boolean; path: string; managedByApp: boolean; registeredInSettings: boolean; outdated: boolean } {
    const exists = fs.existsSync(HOOK_FILE)
    let managedByApp = false
    if (exists) {
      try {
        const content = fs.readFileSync(HOOK_FILE, 'utf-8')
        managedByApp = this.isManagedFile(content)
      } catch {
        // ignore
      }
    }
    const settings = this.readClaudeSettings()
    const registeredInSettings = this.isRegisteredInSettings(settings)
    // 受信箱に対応していない stop.sh や、AskUserQuestion の hook が無い状態は入れ直してもらう
    const outdated = managedByApp && (!this.supportsMailbox() || !this.isAskHookInstalled(settings))
    return { installed: exists, path: HOOK_FILE, managedByApp, registeredInSettings, outdated }
  }
}
