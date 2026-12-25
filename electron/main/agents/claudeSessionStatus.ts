import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { homedir } from 'os'
import type { AgentActivity, SessionLocator } from './types'

// 起動中の claude が自分の状態を書き出すファイル（<pid>.json）。公開仕様ではないので、読めなければ null を返す
const SESSIONS_DIR = path.join(homedir(), '.claude', 'sessions')
/** 見つからなかったときに探し直すまでの間隔（キー入力のたびに ps を呼ばないため） */
const LOOKUP_RETRY_MS = 2000

type SessionFile = { pid?: number; sessionId?: string; status?: string }

const readSession = (pid: number): SessionFile | null => {
  try {
    return JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, `${pid}.json`), 'utf-8')) as SessionFile
  } catch {
    return null
  }
}

const parentPids = (pids: number[]): Map<number, number> => {
  const result = new Map<number, number>()
  let output = ''
  try {
    output = execFileSync('ps', ['-o', 'pid=,ppid=', '-p', pids.join(',')], { encoding: 'utf-8' })
  } catch (e) {
    // 終了済みの PID が混ざると ps は失敗扱いになることがあるが、残りの行は出力される
    output = String((e as { stdout?: unknown }).stdout ?? '')
  }
  for (const line of output.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (pid && ppid) result.set(pid, ppid)
  }
  return result
}

export class ClaudeSessionStatus {
  private pidByShell = new Map<number, number>()
  private missedAt = new Map<number, number>()

  get({ shellPid, sessionId }: SessionLocator): AgentActivity | null {
    const cached = this.pidByShell.get(shellPid)
    let session = cached ? readSession(cached) : null
    if (!session) {
      this.pidByShell.delete(shellPid)
      if (Date.now() - (this.missedAt.get(shellPid) ?? 0) < LOOKUP_RETRY_MS) return null
      const pid = this.findPid(shellPid, sessionId)
      session = pid ? readSession(pid) : null
      if (!pid || !session) {
        this.missedAt.set(shellPid, Date.now())
        return null
      }
      this.missedAt.delete(shellPid)
      this.pidByShell.set(shellPid, pid)
    }
    if (!session.status) return null
    // shell は「入力待ちだが、バックグラウンドのコマンドが動いている」状態
    if (session.status === 'idle' || session.status === 'shell') return 'idle'
    if (session.status === 'waiting') return 'waiting'
    return 'busy'
  }

  /** /clear でセッションIDが変わっても追えるよう、ログインシェルの子プロセスかどうかを先に見る */
  private findPid(shellPid: number, sessionId?: string): number | null {
    let pids: number[]
    try {
      pids = fs
        .readdirSync(SESSIONS_DIR)
        .map((name) => Number(/^(\d+)\.json$/.exec(name)?.[1]))
        .filter((pid) => pid > 0)
    } catch {
      return null
    }
    if (pids.length === 0) return null
    const parents = parentPids(pids)
    return (
      pids.find((pid) => parents.get(pid) === shellPid) ??
      pids.find((pid) => parents.has(pid) && !!sessionId && readSession(pid)?.sessionId === sessionId) ??
      null
    )
  }
}
