import type { AgentCapabilities, AgentId, ClaudeModel, LaunchMode, SlashCommandInfo } from '../../../src/types/ipc'

export type { AgentCapabilities }

export type LaunchOptions = {
  taskId: string
  launchMode?: LaunchMode
  model?: ClaudeModel
  /** presetSessionId のエージェントで、起動前に採番したID */
  sessionId?: string
  /** initialPrompt が argument のエージェントは起動引数に載せる（inject のエージェントは無視する） */
  prompt?: string
  /** imageInput が argument のエージェントは起動引数で添付する */
  images?: string[]
}

export type AgentCommand = {
  /** ログインシェルに書き込むコマンド行（改行は呼び出し側で付ける） */
  command: string
  /** エージェント固有の追加 env。TORIDE_TASK_ID は呼び出し側で必ず付ける */
  env: Record<string, string>
}

/**
 * 補完候補の収集元（SlashCommandService が走査する）。並べた順に優先し、同名は先勝ち
 * - commands: <dir>/**\/*.md（サブディレクトリは名前空間）
 * - skills: <dir>/*\/SKILL.md。nameFromFrontmatter なら frontmatter の name を候補名にする
 * - claude-plugins: ~/.claude/plugins/installed_plugins.json の installPath 配下
 */
export type CommandSource =
  | { type: 'commands'; dir: string; source: SlashCommandInfo['source'] }
  | { type: 'skills'; dir: string; source: SlashCommandInfo['source']; nameFromFrontmatter?: boolean }
  | { type: 'claude-plugins'; userDir: string }

export type AgentReadiness = { ok: true } | { ok: false; reason: string }

/**
 * 起動後に TUI へ送る入力の手順。上から順に実行する。
 * waitFor が timeoutMs 以内に出なければ、以降の手順は送らずに notice を通知する
 */
export type InjectStep =
  | { write: string }
  | { delayMs: number }
  | { waitFor: RegExp; timeoutMs: number; notice: string }

export interface AgentProvider {
  id: AgentId
  /** 通知などに出す表示名 */
  displayName: string
  capabilities: AgentCapabilities
  /** 起動ボタンで選べるモード */
  launchModes: LaunchMode[]
  /** 起動前の確認（未ログインで TUI を立ち上げて ready を誤判定するのを防ぐ） */
  checkReady(): Promise<AgentReadiness>
  buildCommand(opts: LaunchOptions): AgentCommand
  buildResumeCommand(sessionId: string, opts: LaunchOptions): AgentCommand
  /** 新規起動のあと TUI に送る入力。送るものがなければ空配列 */
  buildInitialInput(opts: LaunchOptions): InjectStep[]
  listModels(): Promise<string[]>
  /** プロンプト補完の収集元。workdir はプロジェクト定義を含めるための作業ディレクトリ（解決済みの絶対パス） */
  commandSources(workdir?: string): CommandSource[]
  /**
   * 入力を受け付ける状態になったことの検出パターン（照合対象は ANSI と空白を除いた PTY 出力）。
   * 未指定なら bracketed paste mode の有効化（\x1b[?2004h）で判定する
   */
  readyPattern?: RegExp
  /**
   * PTY 出力からコンテキスト使用量を拾うフォールバックを使うか。
   * ClaudeService.parseContext のパターンは Claude Code の表示に合わせてあるので、他のエージェントでは使わない
   */
  parseStdoutContext?: boolean
  /**
   * 注入してはいけない画面の検出パターン。照合対象は ANSI エスケープと空白を除いた PTY 出力。
   * blockedBy が出たら unblockedBy が出るまで注入しない。注入するものがなくても、出たことは通知する
   */
  injectGuard?: InjectGuard
  /**
   * 起動後に送る本文（ローテーションの handoff 指示）を bracketed paste で囲むか。
   * 囲まないと本文中の改行がキー入力の Enter として届き、ピッカーなどの対話画面で選択を確定させてしまう
   */
  pasteInput?: boolean
  /**
   * 実行中のセッションに、今のターンが終わってから処理されるメッセージを積む（send_to_task）。
   * 持たないエージェントは ToRide の受信箱にためて、Stop hook の応答で渡す（TaskMessageService）
   */
  queueMessage?(sessionId: string, text: string): Promise<{ ok: true } | { ok: false; reason: string }>
  /**
   * 実行中のセッションの状態を返す。分からなければ null（呼び出し側は Stop hook の時刻から推測する）。
   * キー入力のたびに呼ばれるので軽くしておくこと
   */
  getActivity?(session: SessionLocator): AgentActivity | null
  /**
   * セッションの記録ファイルから最後のアシスタント発言（テキストのみ。ツール呼び出しや思考は除く）を読む（get_task_latest_message）。
   * まだ発言が無ければ null。記録ファイルが見つからないなど読めないときは理由を返す
   */
  readLatestAssistantMessage?(session: TranscriptLocation): Promise<LatestAssistantMessageResult>
}

/** idle: 入力待ち / busy: ターンの途中 / waiting: 承認待ちなどのダイアログを表示中 */
export type AgentActivity = 'idle' | 'busy' | 'waiting'

export type SessionLocator = {
  /** エージェントを起動したログインシェルの PID */
  shellPid: number
  sessionId?: string
}

export type TranscriptLocation = {
  sessionId?: string
  /** SessionStart hook で届いた記録ファイルのパス（Codex の rollout） */
  transcriptPath?: string
}

export type LatestAssistantMessage = { text: string; timestamp?: string }

export type LatestAssistantMessageResult =
  | { ok: true; message: LatestAssistantMessage | null }
  | { ok: false; reason: string }

export type InjectGuard = {
  blockedBy: RegExp
  unblockedBy: RegExp
  /** 待っている間に出す通知の本文 */
  notice: string
}
