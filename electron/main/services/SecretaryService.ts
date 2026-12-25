import { randomUUID } from 'crypto'
import fs from 'fs'
import { homedir } from 'os'
import path from 'path'
import type Database from 'better-sqlite3'
import type { AgentId, AppSettings, LaunchMode, TerminalDataEvent } from '../../../src/types/ipc'
import { SECRETARY_SESSION_ID, buildSecretaryInstructions, resolveSecretaryAgent } from '../../../src/utils/secretary'
import type { AgentRegistry } from '../agents/AgentRegistry'
import type { AgentProvider } from '../agents/types'
import type { ClaudeService } from './ClaudeService'
import type { TerminalService } from './TerminalService'

const WORKDIR = path.join(homedir(), '.toride', 'secretary')
const STATE_KEY = 'secretary_state'

type SecretaryState = {
  agent: AgentId
  sessionId?: string
  transcriptPath?: string
}

type Deps = {
  db: Database.Database
  claudeService: ClaudeService
  terminalService: TerminalService
  agentRegistry: AgentRegistry
  getSettings: () => AppSettings
  resolveLaunchMode: (settings: AppSettings) => LaunchMode
  /** Claude に ToRide の MCP が登録されているか（Codex には起動引数で渡すので不要） */
  isClaudeMcpInstalled: () => boolean
  sendData: (event: TerminalDataEvent) => void
  sendReset: (taskId: string) => void
}

/**
 * ToRide 全体で1つだけの秘書セッション。
 *
 * タスクとしては登録しない（ボード・ペイン・レポート・完了処理の対象にしないため）。
 * 人が開いたときに起動し、話しかけられるまで何も送らないので、待機中はトークンを使わない。
 * 役割は起動プロンプトではなく作業ディレクトリの CLAUDE.md / AGENTS.md で渡す。
 * 注入のためのターンが要らず、再開や圧縮のあとも効き続ける
 */
export class SecretaryService {
  private launching: Promise<void> | null = null

  constructor(private deps: Deps) {}

  /** 起動していなければ起動する。前回の会話が残っていれば再開する */
  async open(cols?: number, rows?: number): Promise<void> {
    if (this.launching) return this.launching
    if (this.deps.terminalService.hasSession(SECRETARY_SESSION_ID)) return
    return this.launch(false, cols, rows)
  }

  /** 今の会話を閉じて、新しい会話で起動し直す */
  async restart(cols?: number, rows?: number): Promise<void> {
    if (this.launching) return this.launching
    return this.launch(true, cols, rows)
  }

  /** 会話中のセッションIDを覚える。/clear などで途中から変わることもある */
  recordSession(sessionId: string, transcriptPath?: string): void {
    const state = this.loadState()
    if (!state || (state.sessionId === sessionId && !transcriptPath)) return
    this.saveState({ agent: state.agent, sessionId, transcriptPath })
  }

  private launch(fresh: boolean, cols?: number, rows?: number): Promise<void> {
    this.launching = this.launchOnce(fresh, cols, rows).finally(() => {
      this.launching = null
    })
    return this.launching
  }

  private async launchOnce(fresh: boolean, cols?: number, rows?: number): Promise<void> {
    const { claudeService, terminalService, agentRegistry } = this.deps
    const settings = this.deps.getSettings()
    const { agent, model } = resolveSecretaryAgent(settings)
    const provider = agentRegistry.get(agent)

    // 起動できない状態なら、今の会話を閉じる前に止める
    if (agent === 'claude' && !this.deps.isClaudeMcpInstalled()) {
      throw new Error('秘書は ToRide の MCP サーバーを使います。設定画面で MCP サーバーをインストールしてください')
    }
    const readiness = await provider.checkReady()
    if (!readiness.ok) throw new Error(readiness.reason)

    const resumeSessionId = fresh ? undefined : await this.findResumableSession(provider)
    this.writeInstructions(settings.secretary?.instructions)

    terminalService.kill(SECRETARY_SESSION_ID)
    this.deps.sendReset(SECRETARY_SESSION_ID)

    // 起動前に採番できないエージェント（Codex）のIDは SessionStart hook で届く
    const sessionId = !resumeSessionId && provider.capabilities.presetSessionId ? randomUUID() : undefined
    if (!resumeSessionId) this.saveState({ agent, sessionId })

    claudeService.start(SECRETARY_SESSION_ID, WORKDIR, provider, {
      launchMode: this.deps.resolveLaunchMode(settings),
      model,
      cols,
      rows,
      sessionId,
      resumeSessionId,
    })
    terminalService.onData(SECRETARY_SESSION_ID, (data) =>
      this.deps.sendData({ taskId: SECRETARY_SESSION_ID, data })
    )
  }

  /** 一度も会話していないセッションは記録がなく、再開しようとすると失敗するので除く */
  private async findResumableSession(provider: AgentProvider): Promise<string | undefined> {
    const state = this.loadState()
    if (!state?.sessionId || state.agent !== provider.id) return undefined
    const latest = await provider.readLatestAssistantMessage?.(state)
    return latest?.ok && latest.message ? state.sessionId : undefined
  }

  private writeInstructions(extra?: string): void {
    const content = buildSecretaryInstructions(extra)
    fs.mkdirSync(WORKDIR, { recursive: true })
    for (const name of ['CLAUDE.md', 'AGENTS.md']) fs.writeFileSync(path.join(WORKDIR, name), content, 'utf-8')
  }

  private loadState(): SecretaryState | null {
    const row = this.deps.db.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(STATE_KEY) as
      | { value: string }
      | undefined
    try {
      return row ? (JSON.parse(row.value) as SecretaryState) : null
    } catch {
      return null
    }
  }

  private saveState(state: SecretaryState): void {
    this.deps.db
      .prepare(`INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)`)
      .run(STATE_KEY, JSON.stringify(state))
  }
}
