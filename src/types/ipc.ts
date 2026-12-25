import type { Task, TaskType, RuntimeTask, ArchiveEntry, RuntimeTaskState, DistributiveOmit, RotationConfig, RotationHistoryEntry, RotationHoldReason } from './task'
import type { TicketProviderMeta, TicketFetchResult, PluginCatalogEntry } from './plugin'

// pane設定
export type DevServerConfig = {
  label: string
  command: string
  args: string[]
  // ポート番号（例: "3000"）またはローカル環境のURL（例: "https://localhost.example.test:3000"）
  url?: string
}

export type PaneConfig = {
  id: string
  path: string
  devServers: DevServerConfig[]
}

export type RepoConfig = {
  id: string
  name: string
  panes: PaneConfig[]
}

// タスクを実行するコーディングエージェント。タスク作成時に決める属性で、未指定は 'claude'
export type AgentId = 'claude' | 'codex'

// エージェントごとの能力差。足りない能力は機能を黙って消さず、画面に理由を出すために使う
export type AgentCapabilities = {
  /** pty: TUI を PTY で動かす / http: HTTP サーバー経由で操作する（opencode を想定） */
  driver: 'pty' | 'http'
  /** セッションIDを起動前に ToRide 側で採番して渡せるか */
  presetSessionId: boolean
  /** inject: TUI 起動検知後に入力欄へ書き込む / argument: 起動引数で渡す */
  initialPrompt: 'inject' | 'argument'
  /** prompt: 画像のパスをプロンプトに書いて読ませる / argument: 起動引数で添付する */
  imageInput: 'prompt' | 'argument'
  /** コンテキスト使用量の取得元（statusline: Status Line Hook / transcript: セッションの記録ファイルを tail / none: 表示しない） */
  contextSource: 'statusline' | 'transcript' | 'none'
  /** セッション中に作成された PR URL を検知できるか */
  prDetection: boolean
  /** plan モードへの入り方 */
  planMode: 'flag' | 'slash' | 'none'
  /** セッションローテーションに対応しているか */
  rotation: boolean
  /** プロンプトの先頭でコマンド・スキルを呼ぶ記号（Claude は /スラッシュコマンド、Codex は $スキル名） */
  commandTrigger: '/' | '$'
}

// 画面に出すエージェントの情報（agents:list）
export type AgentInfo = {
  id: AgentId
  displayName: string
  capabilities: AgentCapabilities
  /** 起動ボタンで選べるモード */
  launchModes: LaunchMode[]
}

// 設定画面の Codex 連携セクションに出す状態
export type CodexStatus = {
  /** codex コマンドが見つかったか */
  installed: boolean
  loggedIn: boolean
  /** 起動できない理由。起動できるなら undefined */
  reason?: string
  /** 登録済みペインごとの信頼状態 */
  panes: CodexPaneTrust[]
}

export type CodexPaneTrust = {
  repoName: string
  paneId: string
  path: string
  /** ~/.codex/config.toml の projects のキー（git のメインリポジトリのルートを realpath にしたもの） */
  projectKey: string
  /** trusted / untrusted など config.toml に書かれた値。書かれていなければ undefined */
  trustLevel?: string
}

// 「ペインを信頼済みにする」ボタン（codex:trust-panes）の結果
export type CodexTrustResult = {
  added: string[]
  alreadyTrusted: string[]
  /** trust_level が trusted 以外で書かれているため変更しなかったもの */
  skipped: { projectKey: string; trustLevel: string }[]
  error?: string
}

// Claude起動モード
export type LaunchMode = 'normal' | 'auto' | 'bypass' | 'plan'

// Claude起動モデル。'default' は --model 指定なし、それ以外はエイリアスまたはフルモデルID
// （一覧は /v1/models から動的取得。取得失敗時は opus/sonnet/haiku にフォールバック）
export type ClaudeModel = 'default' | (string & {})

// スラッシュコマンド／スキルの補完候補
// name は名前空間つき（例: "implement" / "lab:implement-issue" / "fe-review:reviewer"）
export type SlashCommandInfo = {
  name: string
  description: string
  kind: 'command' | 'skill'
  source: 'user' | 'project' | 'plugin' | 'system'
  argumentHint?: string  // frontmatter の argument-hint
}

// 補完候補の一覧。trigger はプロンプトの先頭で候補を出す記号（エージェントで変わる）
export type SlashCommandList = {
  trigger: '/' | '$'
  items: SlashCommandInfo[]
}

// GitHub トークン（fine-grained personal access token）
// scope は "owner" または "owner/repo"。トークンは owner/repo → owner の順に引き、
// どちらにも該当しない場合は全owner共通の githubPat にフォールバックする。
export type GitHubTokenEntry = {
  scope: string  // "owner" または "owner/repo"（小文字に正規化して比較）
  token: string  // safeStorageで暗号化して保存
  expiresAt?: string  // 有効期限（ISO8601）。github-authentication-token-expiration ヘッダ由来
  lastCheck?: {  // 最終疎通確認の結果（表示用・平文）
    at: string
    ok: boolean
    message: string
  }
}

// トークン疎通確認の結果
export type GitHubTokenVerifyResult = {
  ok: boolean
  message: string
  login?: string
  expiresAt?: string
  repositories?: string[]  // scope に一致するアクセス可能リポジトリ
  truncated?: boolean  // アクセス可能リポジトリが多く列挙を打ち切ったか
}

// アプリ設定
export type AppSettings = {
  repos: RepoConfig[]
  githubPat?: string  // 全owner共通のフォールバックPAT（safeStorageで暗号化して保存）
  githubTokens?: GitHubTokenEntry[]  // owner / owner/repo 単位のトークン（safeStorageで暗号化して保存）
  githubUsername?: string  // GitHub ユーザー名（PR自動同期用）
  githubPrSyncIntervalMin?: number  // PR同期間隔（分、デフォルト5）
  githubReviewAgentId?: AgentId  // PR自動同期で作成するレビュータスクのエージェント（未設定は codex）
  useDangerouslySkipPermissions?: boolean  // claude --dangerously-skip-permissions で起動するか
  useAutoMode?: boolean  // claude --permission-mode auto で起動するか
  promptTemplates?: Record<string, string>  // タスクタイプ別プロンプトテンプレート
  backgroundImageDir?: string  // 背景画像ディレクトリ
  backgroundIntervalSec?: number  // スライドショー間隔（秒）
  notificationsEnabled?: boolean  // デスクトップ通知を有効にするか（デフォルト: true）
  stopHookPort?: number  // Stop Hook HTTPサーバーのポート（デフォルト: 39457）
  pluginSettings?: Record<string, Record<string, string>>  // チケットプラグイン設定（暗号化フィールドはsafeStorage管理）
  enabledPlugins?: string[]  // 有効なプラグインIDの一覧
  extraPaths?: string[]  // git hooks等の子プロセスに追加するPATHエントリ
  orchestrateSystemPrompt?: string  // orchestrateタスク起動時に先頭に付与するシステムプロンプト
  defaultAgentId?: AgentId  // タスク作成時の既定エージェント（未設定は claude）
  agentDefaults?: Partial<Record<TaskType, AgentId>>  // タスクタイプ別の既定エージェント。defaultAgentId より優先
  // セッションローテーションのグローバル既定値。
  // タスク側が未指定のキーだけここにフォールバックする（オブジェクト単位ではなくキー単位）
  rotationDefaults?: Omit<RotationConfig, 'history'>
  // handoff を書かせる指示文のテンプレート（未設定時はデフォルト）
  // 変数: {used} {handoffPath}
  rotationHandoffInstruction?: string
  // ダッシュボードから立てる orchestrate タスクの内容
  residentOrchestrator?: ResidentOrchestratorConfig
}

// ダッシュボードの「常駐オーケストレータを立てる」ボタンで起票するタスクの設定。
// 画面に出すのは title と prompt だけで、repoId / rotation / autoStart は設定ファイル側の項目
export type ResidentOrchestratorConfig = {
  repoId?: string     // 起票先のリポジトリ。重複チェックのスコープでもある（未設定なら先頭のリポジトリ）
  title?: string      // 変数: {date}（YYYY-MM-DD）。既定「常駐オーケストレータ {date}」
  prompt?: string     // 変数: {date}
  autoStart?: boolean // 既定 true。false にすると起票だけして起動しない
  // 起票するタスクに載せるセッションローテーション設定。
  // rotationDefaults（全タスクに効くグローバル既定値）とは別で、このタスクにだけ効く。
  // enabled は無視され常に true になる（常駐オーケストレータは長時間走る前提のため）
  rotation?: Omit<RotationConfig, 'history'>
}

// 「常駐オーケストレータを立てる」ボタン（residentOrchestrator:run-now）の結果
export type ResidentOrchestratorRunResult =
  | { result: 'created'; taskId: string; title: string; started: boolean }
  | { result: 'skipped'; message: string }
  | { result: 'start-failed'; taskId: string; title: string; message: string }
  | { result: 'error'; message: string }

// セッションローテーションの現在状態
export type RotationStatus = {
  enabled: boolean
  threshold: number
  handoffPath?: string
  usedPercent?: number
  rotationCount: number
  history: RotationHistoryEntry[]
  pending: boolean
  holdReason?: RotationHoldReason
  holdMessage?: string
  baseline?: number
  disabledReason?: string
}

// Git status
export type GitStatusResult = {
  branch: string
  ahead: number
  behind: number
  modified: number
  error?: string
}

// Dev server status
export type DevServerExitInfo = {
  code: number | null
  signal: string | null
  /** 終了時刻（ISO8601） */
  at: string
  /** manual = stop() 経由の意図的な停止 / abnormal = それ以外（クラッシュ・spawn失敗） */
  reason: 'manual' | 'abnormal'
  /** spawn 失敗などのエラーメッセージ */
  message?: string
}

export type DevServerStatus = {
  repoId: string
  paneId: string
  label: string
  running: boolean
  pid?: number
  url?: string  // resolveDevServerUrl で解決済みのURL
  /** 直近の終了情報。一度も終了していなければ undefined */
  lastExit?: DevServerExitInfo
}

// Terminal data event
export type TerminalDataEvent = {
  taskId: string
  data: string
}

// Context parsed from Claude output
// エージェントの利用量（セッション単位の累計値）。レポートの集計に使う
// 値が取れない項目は null。$0 と区別して「未計測」と表示するため 0 で埋めない
export type AgentUsageUpdate = {
  taskId: string
  agent: AgentId
  /** 集計の単位。Claude はセッションID、Codex は rollout ファイルのパス */
  sessionKey: string
  model?: string
  costUsd: number | null
  /** Claude は API 待ち時間、Codex はターンの実行時間（ツール実行を含む） */
  activeMs: number | null
  inputTokens: number | null
  outputTokens: number | null
  /**
   * true のときは、値がプロセスの再起動で 0 に戻る前提で扱う（Claude の statusline）。
   * 前回より小さい値が来たら、それまでの値を積み上げてから足す
   */
  resetAware: boolean
}

// レポートの集計値。costUsd は計測できた分の合計で、未計測の分は unmeasured に数える
export type UsageTotals = {
  costUsd: number
  /** 金額が取れなかったタスク数（記録なし・金額なしのセッションを含む） */
  unmeasured: number
  activeMs: number
  inputTokens: number
  outputTokens: number
}

export type ReportAgentRow = { agent: AgentId; taskCount: number } & UsageTotals

export type ReportTaskRow = {
  taskId: string
  title: string
  type: string
  status: string
  agent: AgentId
  archived: boolean
  /** 親（施策そのもの）なら true */
  isRoot: boolean
  models: string[]
  /** 記録が1件もなければ null（statusline 未導入や未起動） */
  usage: (UsageTotals & { sessions: number }) | null
}

// タスク作成・編集時に選べるレポートの紐付け先
export type ReportLinkTarget = {
  taskId: string
  title: string
  type: string
  archived: boolean
  /** すでにレポートに出ている（オーケストレーションか、紐付いたタスクがある） */
  isInitiative: boolean
}

export type InitiativeReport = {
  taskId: string
  title: string
  status: string
  archived: boolean
  startedAt: string | null
  /** 完了時刻。進行中か、完了時刻の記録がなければ null */
  completedAt: string | null
  /** 親が未完了か、紐付いたタスクに実行中のものがある */
  ongoing: boolean
  byAgent: ReportAgentRow[]
  tasks: ReportTaskRow[]
}

export type ContextInfo = {
  taskId: string
  used: number
  limit: number
}

// IPC チャンネル定義（型安全のため）
export type IpcChannels = {
  // Tasks
  'tasks:list': [void, RuntimeTask[]]
  'tasks:create': [DistributiveOmit<Task, 'id' | 'created_at'>, RuntimeTask]
  'tasks:update': [{ id: string; data: Partial<Task & RuntimeTaskState> }, RuntimeTask]
  'tasks:delete': [string, void]
  'tasks:archive': [string, void]
  'tasks:list-archived': [void, ArchiveEntry[]]
  'tasks:delete-archived': [string, void]
  'tasks:archive-all-done': [void, number]
  'tasks:delete-all-archived': [void, number]
  'tasks:restore-archived': [string, RuntimeTask]

  // Terminal
  'terminal:start': [{ taskId: string; workdir: string }, void]
  'terminal:write': [{ taskId: string; data: string }, void]
  'terminal:kill': [string, void]
  'terminal:resize': [{ taskId: string; cols: number; rows: number }, void]

  // Git
  'git:status': [string, GitStatusResult]
  'git:branches': [string, string[]]

  // Claude
  'claude:start': [{ taskId: string; workdir: string; prompt?: string; cols?: number; rows?: number; launchMode?: LaunchMode; model?: ClaudeModel }, void]
  'claude:resume': [{ taskId: string; cols?: number; rows?: number; launchMode?: LaunchMode; model?: ClaudeModel }, void]
  'claude:list-models': [AgentId | undefined, string[]]

  // Agents
  'agents:list': [void, AgentInfo[]]
  'codex:status': [{ refresh?: boolean } | undefined, CodexStatus]
  'codex:trust-panes': [void, CodexTrustResult]
  'claude:list-commands': [{ workdir?: string; agentId?: AgentId }, SlashCommandList]

  // Dev Server
  'devserver:start': [{ repoId: string; paneId: string; label: string }, void]
  'devserver:stop': [{ repoId: string; paneId: string; label: string }, void]
  'devserver:status': [void, DevServerStatus[]]
  'devserver:log': [{ repoId: string; paneId: string; label: string }, string]

  // Settings
  'settings:get': [void, AppSettings]
  'settings:set': [Partial<AppSettings>, void]
  'residentOrchestrator:run-now': [void, ResidentOrchestratorRunResult]
  'settings:export': [void, boolean]
  'settings:import': [void, AppSettings | null]

  // Shell
  'shell:open-external': [string, void]
  'shell:list-images': [string, string[]]

  // Dialog
  'dialog:open-directory': [void, string | null]
  'dialog:open-images': [void, string[] | null]

  // Images
  'images:import': [string[], string[]]
  'images:delete': [string[], void]

  // GitHub
  'github:sync-prs': [void, { created: number; total: number; authErrors: string[] }]
  'github:dismiss-pr': [string, void]
  'github:verify-token': [{ scope: string; token: string }, GitHubTokenVerifyResult]
  'github:repo-owners': [void, string[]]

  // Ticket
  'ticket:fetch': [string, TicketFetchResult]
  'ticket:providers': [void, TicketProviderMeta[]]

  // Plugin
  'plugin:catalog': [void, PluginCatalogEntry[]]
  'plugin:install': [string, void]
  'plugin:uninstall': [string, void]

  // Hooks
  'hooks:status': [void, { installed: boolean; path: string; managedByApp: boolean; registeredInSettings: boolean; outdated?: boolean }]
  'hooks:install': [void, { success: boolean; error?: string }]
  'hooks:uninstall': [void, { success: boolean; error?: string }]

  // Status Line
  'hooks:statusline-status': [void, { installed: boolean; path: string; managedByApp: boolean; registeredInSettings: boolean }]
  'hooks:statusline-install': [void, { success: boolean; error?: string }]
  'hooks:statusline-uninstall': [void, { success: boolean; error?: string }]

  // Session Rotation
  'rotation:status': [string, RotationStatus | null]
  'rotation:rotate-now': [string, void]

  // Notifications
  'notifications:list': [void, NotificationRecord[]]
  'notifications:markRead': [string, void]
  'notifications:markAllRead': [void, void]
  'notifications:delete': [string, void]
  'notifications:clear': [void, void]

  // レポート
  'report:get': [void, InitiativeReport[]]
  'report:open-window': [void, void]
  'report:link-targets': [string | undefined, ReportLinkTarget[]]

  // MCP Server
  'mcp:status': [void, { installed: boolean; url: string }]
  'mcp:install': [void, { success: boolean; error?: string }]
  'mcp:uninstall': [void, { success: boolean; error?: string }]
}

// 通知クリック時のナビゲーション先
export type NavigationPayload =
  | { type: 'task'; taskId: string }
  | { type: 'pr-detected'; taskId: string }
  | { type: 'devserver'; repoId: string; paneId: string; label: string }

// 通知履歴のカテゴリ。Stop Hook 由来のタスク完了通知は履歴に残さないため含めない
export type NotificationCategory = 'context' | 'rotation' | 'devserver' | 'mcp' | 'session' | 'question'
export type NotificationLevel = 'info' | 'warning' | 'error'

export type NotificationRecord = {
  id: string
  category: NotificationCategory
  level: NotificationLevel
  title: string
  body: string
  /** クリック時の遷移先。デスクトップ通知のクリックと同じ挙動を一覧からも再現する */
  navigation: NavigationPayload | null
  createdAt: string
  readAt: string | null
}

// window.api の型定義（preload で expose するもの）
export type WindowApi = {
  tasks: {
    list: () => Promise<RuntimeTask[]>
    create: (task: DistributiveOmit<Task, 'id' | 'created_at'>) => Promise<RuntimeTask>
    update: (id: string, data: Partial<Task & RuntimeTaskState>) => Promise<RuntimeTask>
    delete: (id: string) => Promise<void>
    archive: (id: string) => Promise<void>
    listArchived: () => Promise<ArchiveEntry[]>
    deleteArchived: (id: string) => Promise<void>
    archiveAllDone: () => Promise<number>
    deleteAllArchived: () => Promise<number>
    restoreArchived: (id: string) => Promise<RuntimeTask>
    onUpdated: (callback: () => void) => () => void
  }
  terminal: {
    start: (taskId: string, workdir: string) => Promise<void>
    write: (taskId: string, data: string) => Promise<void>
    kill: (taskId: string) => Promise<void>
    resize: (taskId: string, cols: number, rows: number) => Promise<void>
    onData: (callback: (event: TerminalDataEvent) => void) => () => void
    offData: (taskId: string) => void
    onReset: (callback: (taskId: string) => void) => () => void
  }
  git: {
    status: (workdir: string) => Promise<GitStatusResult>
    branches: (workdir: string) => Promise<string[]>
  }
  claude: {
    start: (taskId: string, workdir: string, prompt?: string, cols?: number, rows?: number, launchMode?: LaunchMode, model?: ClaudeModel) => Promise<void>
    resume: (taskId: string, cols?: number, rows?: number, launchMode?: LaunchMode, model?: ClaudeModel) => Promise<void>
    listModels: (agentId?: AgentId) => Promise<string[]>
    listCommands: (workdir?: string, agentId?: AgentId) => Promise<SlashCommandList>
    onContextUpdate: (callback: (info: ContextInfo) => void) => () => void
  }
  agents: {
    list: () => Promise<AgentInfo[]>
  }
  codex: {
    status: (refresh?: boolean) => Promise<CodexStatus>
    trustPanes: () => Promise<CodexTrustResult>
  }
  devserver: {
    start: (repoId: string, paneId: string, label: string) => Promise<void>
    stop: (repoId: string, paneId: string, label: string) => Promise<void>
    status: () => Promise<DevServerStatus[]>
    onStatusChange: (callback: (statuses: DevServerStatus[]) => void) => () => void
    getLog: (repoId: string, paneId: string, label: string) => Promise<string>
  }
  settings: {
    get: () => Promise<AppSettings>
    set: (settings: Partial<AppSettings>) => Promise<void>
    export: () => Promise<boolean>
    import: () => Promise<AppSettings | null>
  }
  shell: {
    openExternal: (url: string) => Promise<void>
    listImages: (dir: string) => Promise<string[]>
  }
  dialog: {
    openDirectory: () => Promise<string | null>
    openImages: () => Promise<string[] | null>
  }
  images: {
    import: (sourcePaths: string[]) => Promise<string[]>
    delete: (paths: string[]) => Promise<void>
  }
  github: {
    syncPRs: () => Promise<{ created: number; total: number; authErrors: string[] }>
    dismissPr: (taskId: string) => Promise<void>
    verifyToken: (scope: string, token: string) => Promise<GitHubTokenVerifyResult>
    repoOwners: () => Promise<string[]>
  }
  ticket: {
    fetch: (url: string) => Promise<TicketFetchResult>
    providers: () => Promise<TicketProviderMeta[]>
    catalog: () => Promise<PluginCatalogEntry[]>
    install: (id: string) => Promise<void>
    uninstall: (id: string) => Promise<void>
  }
  hooks: {
    status: () => Promise<{ installed: boolean; path: string; managedByApp: boolean; registeredInSettings: boolean; outdated?: boolean }>
    install: () => Promise<{ success: boolean; error?: string }>
    uninstall: () => Promise<{ success: boolean; error?: string }>
    statuslineStatus: () => Promise<{ installed: boolean; path: string; managedByApp: boolean; registeredInSettings: boolean }>
    statuslineInstall: () => Promise<{ success: boolean; error?: string }>
    statuslineUninstall: () => Promise<{ success: boolean; error?: string }>
  }
  rotation: {
    status: (taskId: string) => Promise<RotationStatus | null>
    rotateNow: (taskId: string) => Promise<void>
  }
  residentOrchestrator: {
    runNow: () => Promise<ResidentOrchestratorRunResult>
  }
  mcp: {
    status: () => Promise<{ installed: boolean; url: string }>
    install: () => Promise<{ success: boolean; error?: string }>
    uninstall: () => Promise<{ success: boolean; error?: string }>
  }
  system: {
    onResume: (callback: () => void) => () => void
  }
  notifications: {
    list: () => Promise<NotificationRecord[]>
    markRead: (id: string) => Promise<void>
    markAllRead: () => Promise<void>
    delete: (id: string) => Promise<void>
    clear: () => Promise<void>
    onUpdated: (callback: () => void) => () => void
  }
  navigation: {
    onNavigateTo: (callback: (payload: NavigationPayload) => void) => () => void
  }
  report: {
    get: () => Promise<InitiativeReport[]>
    openWindow: () => Promise<void>
    linkTargets: (excludeId?: string) => Promise<ReportLinkTarget[]>
  }
}
