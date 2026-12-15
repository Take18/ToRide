import type Database from 'better-sqlite3'
import type { RuntimeTask, ArchiveEntry, TaskStatus } from '../../../src/types/task'
import type {
  AgentId,
  AgentUsageUpdate,
  InitiativeReport,
  ReportLinkTarget,
  ReportAgentRow,
  ReportTaskRow,
  UsageTotals,
} from '../../../src/types/ipc'

type MetricKey = 'costUsd' | 'activeMs' | 'inputTokens' | 'outputTokens'
const METRIC_KEYS: MetricKey[] = ['costUsd', 'activeMs', 'inputTokens', 'outputTokens']

// base は再起動前までに積み上げた値、raw は今のプロセスが最後に報告した値。合計は base + raw。
// 値が一度も取れていない項目は持たない（null と 0 を区別する）
type Metric = { base: number; raw: number }
type Metrics = Partial<Record<MetricKey, Metric>>

type UsageRow = {
  task_id: string
  session_key: string
  agent: string
  model: string | null
  metrics: string
}

type TaskLike = RuntimeTask & { archived: boolean }

export type UsageServiceDeps = {
  listTasks: () => RuntimeTask[]
  listArchived: () => ArchiveEntry[]
}

/**
 * エージェントの利用量と、タスクの開始・完了時刻を記録し、施策（orchestrate タスク）単位に集計する。
 * 利用量はセッション単位の累計で届くので、足し込まずに最新値で置き換える
 */
export class UsageService {
  constructor(
    private db: Database.Database,
    private deps: UsageServiceDeps
  ) {}

  record(update: AgentUsageUpdate): void {
    const now = new Date().toISOString()
    const row = this.db
      .prepare(`SELECT metrics FROM agent_usage WHERE task_id = ? AND session_key = ?`)
      .get(update.taskId, update.sessionKey) as { metrics: string } | undefined
    let metrics: Metrics = {}
    try {
      metrics = row ? (JSON.parse(row.metrics) as Metrics) : {}
    } catch {
      metrics = {}
    }

    for (const key of METRIC_KEYS) {
      const value = update[key]
      if (value == null || !Number.isFinite(value)) continue
      const current = metrics[key]
      if (!current) {
        metrics[key] = { base: 0, raw: value }
      } else if (update.resetAware && value < current.raw) {
        // 同じセッションを再開して、プロセスの累計が 0 から数え直しになった
        metrics[key] = { base: current.base + current.raw, raw: value }
      } else {
        metrics[key] = { base: current.base, raw: value }
      }
    }

    this.db
      .prepare(
        `INSERT INTO agent_usage (task_id, session_key, agent, model, metrics, first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id, session_key) DO UPDATE SET
           model = COALESCE(excluded.model, agent_usage.model),
           metrics = excluded.metrics,
           updated_at = excluded.updated_at`
      )
      .run(
        update.taskId,
        update.sessionKey,
        update.agent,
        update.model ?? null,
        JSON.stringify(metrics),
        now,
        now
      )
  }

  /** TaskService の status 変化から呼ぶ。最初の開始と、最後の完了を残す */
  recordStatus(taskId: string, to: TaskStatus): void {
    const now = new Date().toISOString()
    this.db.prepare(`INSERT OR IGNORE INTO task_timeline (task_id) VALUES (?)`).run(taskId)
    if (to === 'doing') {
      this.db
        .prepare(
          `UPDATE task_timeline SET started_at = COALESCE(started_at, ?), completed_at = NULL WHERE task_id = ?`
        )
        .run(now, taskId)
    } else if (to === 'done') {
      this.db.prepare(`UPDATE task_timeline SET completed_at = ? WHERE task_id = ?`).run(now, taskId)
    } else {
      this.db.prepare(`UPDATE task_timeline SET completed_at = NULL WHERE task_id = ?`).run(taskId)
    }
  }

  /**
   * レポートの紐付け先の候補。親を持たないタスク（生きているものと、施策になっているアーカイブ済みのもの）。
   * excludeId を渡すと、そのタスクと子孫を除く（自分の子孫を親にすると循環して集計から消えるため）
   */
  listLinkTargets(excludeId?: string): ReportLinkTarget[] {
    const { byId, children } = this.loadTaskTree()
    const excluded = new Set<string>()
    if (excludeId) {
      const walk = (id: string): void => {
        if (excluded.has(id)) return
        excluded.add(id)
        for (const c of children.get(id) ?? []) walk(c.id)
      }
      walk(excludeId)
    }
    return [...byId.values()]
      .filter((t) => !excluded.has(t.id) && !hasParent(t, byId))
      .filter((t) => !t.archived || isInitiativeRoot(t, children))
      .sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
      .map((t) => ({
        taskId: t.id,
        title: t.title,
        type: t.type,
        archived: t.archived,
        isInitiative: isInitiativeRoot(t, children),
      }))
  }

  private loadTaskTree(): { byId: Map<string, TaskLike>; children: Map<string, TaskLike[]> } {
    const tasks: TaskLike[] = [
      ...this.deps.listTasks().map((t) => ({ ...t, archived: false })),
      // 復元済みのアーカイブと重複しないよう、生きているタスクを優先する
      ...this.deps.listArchived().map((e) => ({ ...e.task_data, archived: true })),
    ]
    const byId = new Map<string, TaskLike>()
    for (const t of tasks) if (!byId.has(t.id)) byId.set(t.id, t)

    const children = new Map<string, TaskLike[]>()
    for (const t of byId.values()) {
      if (!t.parentTaskId || !byId.has(t.parentTaskId)) continue
      const list = children.get(t.parentTaskId) ?? []
      list.push(t)
      children.set(t.parentTaskId, list)
    }
    return { byId, children }
  }

  buildReport(): InitiativeReport[] {
    const { byId, children } = this.loadTaskTree()
    const usageByTask = this.loadUsage()
    const timeline = this.loadTimeline()

    // 親を持たないタスクのうち、オーケストレーションか、ほかのタスクが紐付いているものを施策とする
    const roots = [...byId.values()].filter((t) => !hasParent(t, byId) && isInitiativeRoot(t, children))

    const reports = roots.map((root) => {
      // 子のオーケストレーションが孫を起票することもあるので子孫まで辿る
      const members: TaskLike[] = []
      const seen = new Set<string>()
      const walk = (t: TaskLike): void => {
        if (seen.has(t.id)) return
        seen.add(t.id)
        members.push(t)
        for (const c of children.get(t.id) ?? []) walk(c)
      }
      walk(root)

      const taskRows: ReportTaskRow[] = members.map((t) => {
        const sessions = usageByTask.get(t.id) ?? []
        return {
          taskId: t.id,
          title: t.title,
          type: t.type,
          status: t.status,
          agent: t.agent ?? 'claude',
          archived: t.archived,
          isRoot: t.id === root.id,
          models: [...new Set(sessions.map((s) => s.model).filter((m): m is string => !!m))],
          usage: sessions.length > 0 ? { ...sumSessions(sessions), sessions: sessions.length } : null,
        }
      })

      const agents = new Map<AgentId, ReportAgentRow>()
      for (const row of taskRows) {
        const acc = agents.get(row.agent) ?? { agent: row.agent, taskCount: 0, ...emptyTotals() }
        acc.taskCount++
        if (row.usage) {
          acc.costUsd += row.usage.costUsd
          acc.unmeasured += row.usage.unmeasured
          acc.activeMs += row.usage.activeMs
          acc.inputTokens += row.usage.inputTokens
          acc.outputTokens += row.usage.outputTokens
        } else {
          acc.unmeasured++
        }
        agents.set(row.agent, acc)
      }

      const starts = members
        .map((t) => timeline.get(t.id)?.started_at ?? null)
        .filter((s): s is string => !!s)
      const startedAt = starts.length > 0 ? starts.sort()[0] : (root.created_at ?? null)
      // 複数のオーケストレーションを合算した施策では、親が完了しても紐付けた側が動いていることがある
      const ongoing = root.status !== 'done' || members.some((t) => t.status === 'doing')
      let completedAt: string | null = null
      if (!ongoing) {
        const ends = members
          .filter((t) => t.status === 'done')
          .map((t) => timeline.get(t.id)?.completed_at ?? t.completedAt ?? null)
          .filter((e): e is string => !!e)
          .sort()
        completedAt = ends.length > 0 ? ends[ends.length - 1] : null
      }

      return {
        taskId: root.id,
        title: root.title,
        status: root.status,
        archived: root.archived,
        startedAt,
        completedAt,
        ongoing,
        byAgent: [...agents.values()].sort((a, b) => a.agent.localeCompare(b.agent)),
        tasks: taskRows,
      }
    })

    return reports.sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''))
  }

  private loadUsage(): Map<string, Array<{ model: string | null; metrics: Metrics }>> {
    const rows = this.db
      .prepare(`SELECT task_id, session_key, agent, model, metrics FROM agent_usage`)
      .all() as UsageRow[]
    const map = new Map<string, Array<{ model: string | null; metrics: Metrics }>>()
    for (const row of rows) {
      let metrics: Metrics = {}
      try {
        metrics = JSON.parse(row.metrics) as Metrics
      } catch {
        metrics = {}
      }
      const list = map.get(row.task_id) ?? []
      list.push({ model: row.model, metrics })
      map.set(row.task_id, list)
    }
    return map
  }

  private loadTimeline(): Map<string, { started_at: string | null; completed_at: string | null }> {
    const rows = this.db
      .prepare(`SELECT task_id, started_at, completed_at FROM task_timeline`)
      .all() as Array<{ task_id: string; started_at: string | null; completed_at: string | null }>
    return new Map(rows.map((r) => [r.task_id, r]))
  }
}

function hasParent(t: TaskLike, byId: Map<string, TaskLike>): boolean {
  return !!t.parentTaskId && t.parentTaskId !== t.id && byId.has(t.parentTaskId)
}

function isInitiativeRoot(t: TaskLike, children: Map<string, TaskLike[]>): boolean {
  return t.type === 'orchestrate' || (children.get(t.id)?.length ?? 0) > 0
}

function emptyTotals(): UsageTotals {
  return { costUsd: 0, unmeasured: 0, activeMs: 0, inputTokens: 0, outputTokens: 0 }
}

function total(m: Metric | undefined): number | null {
  return m ? m.base + m.raw : null
}

function sumSessions(sessions: Array<{ metrics: Metrics }>): UsageTotals {
  const acc = emptyTotals()
  let missingCost = false
  for (const { metrics } of sessions) {
    const cost = total(metrics.costUsd)
    if (cost == null) missingCost = true
    else acc.costUsd += cost
    acc.activeMs += total(metrics.activeMs) ?? 0
    acc.inputTokens += total(metrics.inputTokens) ?? 0
    acc.outputTokens += total(metrics.outputTokens) ?? 0
  }
  // タスク単位で数える。セッションの一部でも金額が取れなければ、そのタスクは未計測を含む
  acc.unmeasured = missingCost ? 1 : 0
  return acc
}
