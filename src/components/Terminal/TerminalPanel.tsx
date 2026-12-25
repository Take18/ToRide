import { useEffect, useRef, useCallback, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { SerializeAddon } from '@xterm/addon-serialize'
import '@xterm/xterm/css/xterm.css'
import { useTerminalStore, clampPanelWidth } from '../../stores/terminalStore'
import { useTaskStore } from '../../stores/taskStore'
import ConfirmDialog from '../Common/ConfirmDialog'
import Toast from '../Common/Toast'
import { SECRETARY_SESSION_ID, secretaryErrorMessage } from '../../utils/secretary'

type TerminalEntry = {
  terminal: Terminal
  fitAddon: FitAddon
  serializeAddon: SerializeAddon
  container: HTMLDivElement  // per-task専用コンテナ（使い回す）
  opened: boolean
}

/**
 * 最下部へスクロールし、DOM のスクロール位置も xterm の内部状態に揃える。
 * コンテナを DOM から外す・非表示にすると scrollTop やスクロール領域の高さだけがずれる。
 * 内部位置がすでに最下部だと scrollToBottom() は何もせず、ずれが残るため、
 * 一度先頭へ動かして xterm に同期させる（描画は次フレームなのでちらつかない）。
 */
function syncScrollToBottom(terminal: Terminal): void {
  terminal.scrollToTop()
  terminal.scrollToBottom()
}

export default function TerminalPanel() {
  const isOpen = useTerminalStore((s) => s.isOpen)
  const activeTaskId = useTerminalStore((s) => s.activeTaskId)
  const devServerLogKey = useTerminalStore((s) => s.devServerLogKey)
  const closeTerminal = useTerminalStore((s) => s.closeTerminal)
  const setPanelDimensions = useTerminalStore((s) => s.setPanelDimensions)
  const panelWidth = useTerminalStore((s) => s.panelWidth)
  const isResizing = useTerminalStore((s) => s.isResizing)

  const tasks = useTaskStore((s) => s.tasks)
  const activeTask = activeTaskId ? tasks.find((t) => t.id === activeTaskId) : null
  const isSecretary = activeTaskId === SECRETARY_SESSION_ID
  const [confirmingRestart, setConfirmingRestart] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [restartError, setRestartError] = useState<string | null>(null)

  const restartSecretary = async () => {
    setConfirmingRestart(false)
    setRestarting(true)
    try {
      const { panelCols, panelRows } = useTerminalStore.getState()
      await window.api.secretary.restart(panelCols, panelRows)
      terminalsRef.current.get(SECRETARY_SESSION_ID)?.terminal.focus()
    } catch (e) {
      setRestartError(`新しい会話を始められませんでした: ${secretaryErrorMessage(e)}`)
    } finally {
      setRestarting(false)
    }
  }

  // ターミナルコンテンツを表示するpanelコンテナ
  const panelContainerRef = useRef<HTMLDivElement>(null)
  // per-task terminalエントリ（dispose しない・使い回す）
  const terminalsRef = useRef<Map<string, TerminalEntry>>(new Map())
  const currentTaskRef = useRef<string | null>(null)
  const resizeObserverRef = useRef<ResizeObserver | null>(null)
  // スリープ復帰時に保存したシリアライズバッファ
  const savedBuffers = useRef<Map<string, string>>(new Map())
  // xterm 再生成トリガー
  const [refreshKey, setRefreshKey] = useState(0)

  const getOrCreateEntry = useCallback((taskId: string): TerminalEntry => {
    const existing = terminalsRef.current.get(taskId)
    if (existing) return existing

    const { panelCols, panelRows } = useTerminalStore.getState()
    const terminal = new Terminal({
      cols: panelCols,
      rows: panelRows,
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'Menlo, Monaco, "Courier New", monospace',
      theme: {
        background: '#1a1b1e',
        foreground: '#e2e8f0'
      },
      linkHandler: {
        activate: (_event, url) => {
          window.api.shell.openExternal(url)
        }
      }
    })
    const fitAddon = new FitAddon()
    const serializeAddon = new SerializeAddon()
    terminal.loadAddon(fitAddon)
    terminal.loadAddon(serializeAddon)
    terminal.loadAddon(new WebLinksAddon((_, url) => {
      window.api.shell.openExternal(url)
    }))

    // per-task専用コンテナdiv（DOM要素として使い回す）
    const container = document.createElement('div')
    container.style.width = '100%'
    container.style.height = '100%'

    const entry: TerminalEntry = { terminal, fitAddon, serializeAddon, container, opened: false }
    terminalsRef.current.set(taskId, entry)
    return entry
  }, [])

  // activeTaskId変化 or isOpen変化でターミナルをマウント
  useEffect(() => {
    if (!isOpen || !activeTaskId || !panelContainerRef.current) return

    const panelEl = panelContainerRef.current

    // 前のタスクのコンテナを取り外す（disposeしない）
    if (currentTaskRef.current && currentTaskRef.current !== activeTaskId) {
      const prev = terminalsRef.current.get(currentTaskRef.current)
      if (prev && panelEl.contains(prev.container)) {
        panelEl.removeChild(prev.container)
      }
    }

    const entry = getOrCreateEntry(activeTaskId)
    currentTaskRef.current = activeTaskId

    // まだ開いていなければ open する（xterm は1回だけ）
    if (!panelEl.contains(entry.container)) {
      panelEl.appendChild(entry.container)
    }

    // xtermがまだopenされていなければopen（1タスクにつき1回のみ）
    if (!entry.opened) {
      entry.terminal.open(entry.container)
      entry.opened = true
      // スリープ復帰時に保存したバッファを復元
      const saved = savedBuffers.current.get(activeTaskId)
      if (saved) {
        entry.terminal.write(saved)
        savedBuffers.current.delete(activeTaskId)
      }
    }

    requestAnimationFrame(() => {
      try {
        entry.fitAddon.fit()
        syncScrollToBottom(entry.terminal)
        window.api.terminal.resize(activeTaskId, entry.terminal.cols, entry.terminal.rows).catch(() => {})
        setPanelDimensions(entry.terminal.cols, entry.terminal.rows)
        entry.terminal.focus()
      } catch {
        // ignore fit errors
      }
    })

    // キー入力 → pty
    const disposable = entry.terminal.onData((data) => {
      // 完了時などセッションが既に終了していることがあるので、失敗は握り潰す
      window.api.terminal.write(activeTaskId, data).catch(() => {})
    })

    return () => {
      disposable.dispose()
    }
  }, [isOpen, activeTaskId, getOrCreateEntry, refreshKey])

  // パネルが再表示された時にリサイズ＆強制再描画
  useEffect(() => {
    if (!isOpen || !activeTaskId) return
    const entry = terminalsRef.current.get(activeTaskId)
    if (!entry) return
    requestAnimationFrame(() => {
      try {
        entry.fitAddon.fit()
        entry.terminal.refresh(0, entry.terminal.rows - 1)
        syncScrollToBottom(entry.terminal)
        window.api.terminal.resize(activeTaskId, entry.terminal.cols, entry.terminal.rows).catch(() => {})
      } catch {
        // ignore
      }
    })
  }, [isOpen, activeTaskId])

  // 初回表示前もxtermに書き込み、後から開いたときのスクロール履歴を残す
  useEffect(() => {
    const unsub = window.api.terminal.onData((event) => {
      getOrCreateEntry(event.taskId).terminal.write(event.data)
    })
    return unsub
  }, [getOrCreateEntry])

  // タスク再起動時のターミナルリセット
  useEffect(() => {
    const unsub = window.api.terminal.onReset((taskId) => {
      const entry = terminalsRef.current.get(taskId)
      if (entry) {
        entry.terminal.reset()
      }
    })
    return unsub
  }, [])

  // ResizeObserver
  useEffect(() => {
    if (!panelContainerRef.current) return

    resizeObserverRef.current = new ResizeObserver(() => {
      if (activeTaskId && isOpen) {
        const entry = terminalsRef.current.get(activeTaskId)
        if (entry) {
          try {
            entry.fitAddon.fit()
            window.api.terminal.resize(activeTaskId, entry.terminal.cols, entry.terminal.rows).catch(() => {})
            useTerminalStore.getState().setPanelDimensions(entry.terminal.cols, entry.terminal.rows)
          } catch {
            // ignore
          }
        }
      }
    })

    resizeObserverRef.current.observe(panelContainerRef.current)

    return () => {
      resizeObserverRef.current?.disconnect()
    }
  }, [activeTaskId, isOpen])

  // スリープ復帰: バッファ保存 → xterm 再生成
  useEffect(() => {
    const unsub = window.api.system.onResume(() => {
      for (const [taskId, entry] of terminalsRef.current) {
        try {
          savedBuffers.current.set(taskId, entry.serializeAddon.serialize())
        } catch {
          // ignore
        }
        if (panelContainerRef.current?.contains(entry.container)) {
          panelContainerRef.current.removeChild(entry.container)
        }
        entry.terminal.dispose()
      }
      terminalsRef.current.clear()
      currentTaskRef.current = null
      // GPU 安定を待ってから再描画トリガー
      setTimeout(() => {
        setRefreshKey((k) => k + 1)
      }, 300)
    })
    return unsub
  }, [])

  // ウィンドウフォーカス復帰時に再描画（アプリ切替用）
  useEffect(() => {
    const refresh = () => {
      const { activeTaskId: tid, isOpen: open } = useTerminalStore.getState()
      if (!tid || !open) return
      const entry = terminalsRef.current.get(tid)
      if (!entry) return
      requestAnimationFrame(() => {
        try {
          entry.fitAddon.fit()
          entry.terminal.refresh(0, entry.terminal.rows - 1)
          syncScrollToBottom(entry.terminal)
          window.api.terminal.resize(tid, entry.terminal.cols, entry.terminal.rows).catch(() => {})
        } catch {
          // ignore
        }
      })
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') refresh()
    }

    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', refresh)
    // スリープ復帰は system:resume ハンドラーが担当

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', refresh)
    }
  }, [])

  // アンマウント時のみdispose（パネルを閉じただけではdisposeしない）
  useEffect(() => {
    return () => {
      terminalsRef.current.forEach(({ terminal }) => terminal.dispose())
      terminalsRef.current.clear()
    }
  }, [])

  // 左端ハンドルのドラッグでパネル幅を変更
  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    const { setPanelWidth, setResizing } = useTerminalStore.getState()
    setResizing(true)
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const onMouseMove = (ev: MouseEvent) => {
      setPanelWidth(clampPanelWidth(window.innerWidth - ev.clientX))
    }
    const onMouseUp = () => {
      document.removeEventListener('mousemove', onMouseMove)
      document.removeEventListener('mouseup', onMouseUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      setResizing(false)
    }
    document.addEventListener('mousemove', onMouseMove)
    document.addEventListener('mouseup', onMouseUp)
  }, [])

  // isOpenがfalseの時もコンポーネントは存在し続けてPTYデータを受け取り続ける
  return (
    <div
      className="fixed top-0 right-0 h-full bg-gray-900 border-l border-gray-700 flex flex-col z-40"
      style={{ width: panelWidth, display: isOpen ? 'flex' : 'none' }}
    >
      {/* リサイズハンドル */}
      <div
        onMouseDown={handleResizeStart}
        className={`absolute top-0 left-0 h-full w-1.5 -ml-0.5 cursor-col-resize z-50 hover:bg-blue-500/60 ${
          isResizing ? 'bg-blue-500/60' : ''
        }`}
      />

      {/* Header */}
      <div className="flex items-center justify-between px-4 py-2 border-b border-gray-700">
        <div className="flex flex-col min-w-0 flex-1">
          <div className="text-xs text-gray-400 leading-tight">
            {activeTask ? 'Terminal' : devServerLogKey ? 'Log' : 'Terminal'}
          </div>
          <div className="text-sm font-medium text-white truncate">
            {activeTask
              ? activeTask.title
              : isSecretary
              ? '秘書'
              : devServerLogKey
              ? devServerLogKey.slice(devServerLogKey.indexOf(':') + 1)
              : '—'}
          </div>
        </div>
        <div className="flex items-center gap-2">
          {isSecretary && (
            <button
              onClick={() => setConfirmingRestart(true)}
              disabled={restarting}
              className="px-2 py-0.5 rounded bg-gray-700 hover:bg-gray-600 text-xs text-gray-300 disabled:opacity-50"
            >
              {restarting ? '起動中...' : '新しい会話'}
            </button>
          )}
          <span className="text-xs text-gray-600">Ctrl+`</span>
          <button
            onClick={closeTerminal}
            aria-label="\u30BF\u30FC\u30DF\u30CA\u30EB\u3092\u9589\u3058\u308B"
            className="text-gray-400 hover:text-white text-lg leading-none outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded px-1"
          >
            {'\u00D7'}
          </button>
        </div>
      </div>

      {/* ターミナルコンテンツ - 常にDOMに存在させてxterm detach問題を防ぐ */}
      <div
        ref={panelContainerRef}
        className="flex-1 overflow-hidden"
        style={{ display: activeTaskId && !devServerLogKey ? 'block' : 'none' }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault()
          if (!activeTaskId) return
          const files = Array.from(e.dataTransfer.files)
          const paths = files.map((f) => (f as File & { path: string }).path).filter(Boolean)
          if (paths.length > 0) {
            window.api.terminal.write(activeTaskId, paths.join(' ')).catch(() => {})
          }
        }}
      />

      {devServerLogKey && (
        <div className="flex-1 overflow-auto p-4">
          <DevServerLogView logKey={devServerLogKey} />
        </div>
      )}

      <ConfirmDialog
        isOpen={confirmingRestart}
        title="新しい会話を始めますか？"
        message="今の秘書との会話を閉じます。起動済みのタスクには影響しません。"
        onConfirm={restartSecretary}
        onCancel={() => setConfirmingRestart(false)}
      />
      {restartError && <Toast message={restartError} type="error" onClose={() => setRestartError(null)} />}
    </div>
  )
}

function DevServerLogView({ logKey }: { logKey: string }) {
  const parts = logKey.split(':')
  const repoId = parts[0]
  const paneId = parts[1]
  const label = parts.slice(2).join(':')
  const [log, setLog] = useState('')
  const bottomRef = useRef<HTMLPreElement>(null)

  useEffect(() => {
    let cancelled = false

    const poll = async () => {
      try {
        const text = await window.api.devserver.getLog(repoId, paneId, label)
        if (!cancelled) setLog(text)
      } catch {
        // ignore
      }
    }

    poll()
    const id = setInterval(poll, 1000)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [repoId, paneId, label])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [log])

  return (
    <pre
      ref={bottomRef}
      className="text-xs font-mono text-gray-300 whitespace-pre-wrap break-all"
    >
      {log || <span className="text-gray-500">（ログ待機中...）</span>}
    </pre>
  )
}
