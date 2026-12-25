import { useCallback, useEffect, useState } from 'react'
import type { AgentId, InitiativeReport, ReportAgentRow, ReportTaskRow, UsageTotals } from '../types/ipc'

// 別窓で開くレポート。オーケストレーション（施策）ごとに、経過時間・AI の実行時間・推定コストを
// Claude / Codex に分けて出す。ボードは進行管理に絞るため、ここにだけ集計を置く
const REFRESH_INTERVAL_MS = 15_000

const AGENT_LABEL: Record<AgentId, string> = { claude: 'Claude', codex: 'Codex' }
const STATUS_LABEL: Record<string, string> = { will_do: '未着手', doing: '進行中', done: '完了' }

function formatDuration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}秒`
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 60) return `${minutes}分`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}時間${minutes % 60}分`
  return `${Math.floor(hours / 24)}日${hours % 24}時間`
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function elapsedMs(report: InitiativeReport, now: number): number | null {
  if (!report.startedAt) return null
  if (report.ongoing) return Math.max(0, now - Date.parse(report.startedAt))
  // 完了しているが完了時刻の記録がない（記録を始める前に完了した）施策は、経過時間を出せない
  if (!report.completedAt) return null
  return Math.max(0, Date.parse(report.completedAt) - Date.parse(report.startedAt))
}

/** 金額は計測できた分の合計。取れなかった分は $0 にせず「未計測」と並べる */
function CostCell({ totals, count }: { totals: UsageTotals; count: number }) {
  const allUnmeasured = totals.unmeasured >= count
  return (
    <span>
      {!allUnmeasured && <span className="text-gray-100">${totals.costUsd.toFixed(2)}</span>}
      {totals.unmeasured > 0 && (
        <span className="text-yellow-500 text-xs ml-1">
          {allUnmeasured ? '未計測' : `＋未計測 ${totals.unmeasured}件`}
        </span>
      )}
    </span>
  )
}

function AgentSummary({ row }: { row: ReportAgentRow }) {
  return (
    <div className="flex items-baseline gap-3 text-sm">
      <span className="w-14 text-gray-400">{AGENT_LABEL[row.agent]}</span>
      <span className="w-24 text-gray-200">{formatDuration(row.activeMs)}</span>
      <span className="w-40">
        <CostCell totals={row} count={row.taskCount} />
      </span>
      <span className="text-xs text-gray-500">
        入力 {formatTokens(row.inputTokens)} / 出力 {formatTokens(row.outputTokens)}・{row.taskCount}タスク
      </span>
    </div>
  )
}

function TaskBreakdown({ tasks }: { tasks: ReportTaskRow[] }) {
  return (
    <table className="w-full text-sm mt-3">
      <thead>
        <tr className="text-left text-xs text-gray-500 border-b border-gray-700">
          <th className="py-1 font-normal">タスク</th>
          <th className="py-1 font-normal">状態</th>
          <th className="py-1 font-normal">エージェント・モデル</th>
          <th className="py-1 font-normal text-right">AI実行時間</th>
          <th className="py-1 font-normal text-right">推定コスト</th>
          <th className="py-1 font-normal text-right">トークン（入力/出力）</th>
        </tr>
      </thead>
      <tbody>
        {tasks.map((t) => (
          <tr key={t.taskId} className="border-b border-gray-800">
            <td className="py-1.5 pr-2">
              <span className="text-gray-200">{t.title}</span>
              <span className="ml-2 text-xs text-gray-500">
                {t.isRoot ? `${t.type}・施策本体` : t.type}
                {t.archived ? '・アーカイブ済み' : ''}
              </span>
            </td>
            <td className="py-1.5 text-gray-400">{STATUS_LABEL[t.status] ?? t.status}</td>
            <td className="py-1.5 text-gray-400">
              {AGENT_LABEL[t.agent]}
              {t.models.length > 0 && <span className="text-xs text-gray-500 ml-1">{t.models.join(', ')}</span>}
            </td>
            {t.usage ? (
              <>
                <td className="py-1.5 text-right text-gray-200">{formatDuration(t.usage.activeMs)}</td>
                <td className="py-1.5 text-right">
                  <CostCell totals={t.usage} count={1} />
                </td>
                <td className="py-1.5 text-right text-gray-400">
                  {formatTokens(t.usage.inputTokens)} / {formatTokens(t.usage.outputTokens)}
                </td>
              </>
            ) : (
              <td colSpan={3} className="py-1.5 text-right text-xs text-yellow-500">
                記録なし（未計測）
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export default function ReportPage() {
  const [reports, setReports] = useState<InitiativeReport[] | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const load = useCallback(async () => {
    setReports(await window.api.report.get())
    setNow(Date.now())
  }, [])

  useEffect(() => {
    load()
    const id = setInterval(load, REFRESH_INTERVAL_MS)
    return () => clearInterval(id)
  }, [load])

  return (
    // body は overflow: hidden（ボードの都合）なので、この画面は自分でスクロールさせる
    <div className="h-screen overflow-y-auto bg-gray-900 text-gray-100 p-6">
      <div className="flex items-center justify-between mb-2">
        <h1 className="text-lg font-semibold">レポート</h1>
        <button
          onClick={load}
          className="px-3 py-1.5 rounded bg-gray-700 hover:bg-gray-600 text-sm text-gray-300"
        >
          更新
        </button>
      </div>
      <p className="text-xs text-gray-500 mb-5 leading-relaxed">
        タスクの作成・編集画面の「レポートの紐付け先」で、複数のオーケストレーションや通常のタスクを1つの施策にまとめられる。
        経過時間は施策の開始から完了まで（レビュー・判断待ちを含む）。AI実行時間は Claude が API 待ち時間、Codex
        がターンの実行時間（ツール実行を含む）で、並列に動くと合計が経過時間を超えることがある。推定コストは Claude Code
        の推定額で、実際の請求額ではない。Codex は金額が取れないため、トークン数と「未計測」を出す。
      </p>

      {reports === null && <p className="text-sm text-gray-500">読み込み中...</p>}
      {reports?.length === 0 && (
        <p className="text-sm text-gray-500">
          施策がまだありません。orchestrate タスクと、ほかのタスクが紐付いたタスクが施策としてここに出ます。
        </p>
      )}

      <div className="space-y-3">
        {reports?.map((r) => {
          const elapsed = elapsedMs(r, now)
          const open = expanded === r.taskId
          return (
            <div key={r.taskId} className="rounded border border-gray-700 bg-gray-800/60">
              <button
                onClick={() => setExpanded(open ? null : r.taskId)}
                className="w-full text-left px-4 py-3 hover:bg-gray-800"
              >
                <div className="flex items-baseline justify-between gap-4">
                  <div className="min-w-0">
                    <span className="text-gray-500 mr-2">{open ? '▾' : '▸'}</span>
                    <span className="font-medium">{r.title}</span>
                    <span className="ml-2 text-xs text-gray-500">
                      {STATUS_LABEL[r.status] ?? r.status}
                      {r.archived ? '・アーカイブ済み' : ''}・紐付き{r.tasks.length - 1}件
                    </span>
                  </div>
                  <div className="text-sm whitespace-nowrap">
                    <span className="text-xs text-gray-500 mr-2">経過</span>
                    {elapsed == null ? '—' : formatDuration(elapsed)}
                    {r.ongoing && <span className="text-xs text-gray-500 ml-1">（進行中）</span>}
                    {!r.ongoing && elapsed == null && (
                      <span className="text-xs text-gray-500 ml-1">（完了時刻の記録なし）</span>
                    )}
                  </div>
                </div>
                <div className="mt-2 pl-5 space-y-1">
                  {r.byAgent.map((row) => (
                    <AgentSummary key={row.agent} row={row} />
                  ))}
                </div>
              </button>
              {open && (
                <div className="px-4 pb-4">
                  <TaskBreakdown tasks={r.tasks} />
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
