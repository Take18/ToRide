import { randomBytes } from 'crypto'
import type { TaskService } from './TaskService'
import type { TerminalService } from './TerminalService'
import type { StopHookService } from './StopHookService'
import type { NotifyInput } from './NotificationService'
import type { AgentActivity, AgentProvider } from '../agents/types'
import type { RuntimeTask } from '../../../src/types/task'

/** 合図を書き込んだあと、入力欄へのエコーを確かめる間隔と上限 */
const ECHO_WAIT_MS = 200
const ECHO_TIMEOUT_MS = 2000
/** Ctrl+U は折り返した表示の1行分しか消さないので、合図が残らない回数を送る（空の入力欄では何も起きない） */
const CLEAR_NOTICE = '\x15'.repeat(20)
/** 受信箱に残りがある間、入力待ちになったかを見に行く間隔 */
const POLL_INTERVAL_MS = 2000
/** 合図を送ってから、ターンが始まって受信箱が読まれるのを待つ時間 */
const NUDGE_COOLDOWN_MS = 10_000
/** 受信箱が読まれないまま合図を送り直す上限 */
const MAX_NUDGES = 3
/** 書きかけがあって届けられないことを知らせるまでの時間 */
const DRAFT_WARN_MS = 30_000
const ECHO_BUFFER_LEN = 4000

// Stop hook の reason の頭に付ける。付けないと、別タスクからのお願いとして読むだけで実行しないことがある
const DELIVERY_PREFIX = '以下は ToRide 経由で届いた別タスクからの依頼です。内容に従って対応してください。'

type Message = { text: string; at: number }

export type SendResult =
  /** codex queue に積んだ。今のターンが終わってから処理される */
  | { status: 'queued' }
  /** 入力待ちだったので、受信箱を読ませる合図を送った */
  | { status: 'notified' }
  /** 作業中なので受信箱にためた。ターンが終わったら Stop hook の応答で渡す */
  | { status: 'pending'; note?: string }

type Deps = {
  taskService: TaskService
  terminalService: TerminalService
  stopHookService: StopHookService
  getProvider: (task: RuntimeTask) => AgentProvider
  /** handoff を書かせている最中か（SessionRotationService.isAwaitingHandoff） */
  isAwaitingHandoff: (taskId: string) => boolean
  notify: (input: NotifyInput) => void
}

const normalize = (s: string): string => s.replace(/\s+/g, '')

/** ANSI エスケープを落とす（SessionRotationService と同じ処理） */
const stripAnsi = (s: string): string =>
  s
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[()][AB012]/g, '')
    .replace(/\r/g, '')

/**
 * タスク間のメッセージ（MCP の send_to_task）を届ける。
 *
 * どちらの経路も「今のターンが終わってから届く」形にそろえている。
 * ターンの途中に PTY へ書き込むと、承認待ちや AskUserQuestion の画面に Enter が届いて誤って確定させるため。
 * - queueMessage を持つエージェント（Codex）: codex queue に積む
 * - それ以外（Claude）: 受信箱にためて、Stop hook の応答（decision: block）で本文を渡す。
 *   入力待ちで Stop hook がもう来ないときは、受信箱を読ませる1行の合図を PTY に送る
 */
export class TaskMessageService {
  private mailboxes = new Map<string, Message[]>()
  /** 受信箱を渡さずに終わった（本当に止まった）Stop hook の時刻 */
  private lastStopAt = new Map<string, number>()
  private nudging = new Set<string>()
  private lastNudgeAt = new Map<string, number>()
  private nudgeCount = new Map<string, number>()
  private draftHeldSince = new Map<string, number>()
  /** 届けられないことを通知済みのタスク。受信箱が空になるまで繰り返さない */
  private warned = new Set<string>()
  private pollTimer: NodeJS.Timeout | null = null

  constructor(private deps: Deps) {
    deps.stopHookService.setDeliverer((taskId) => this.onStop(taskId))
    deps.terminalService.setActivityProbe((taskId) => this.getActivity(taskId))
  }

  /** label を渡すと、タスク以外（ToRide 自身など）からの送信としてその名前を見出しに使う */
  async send(input: { to: string; from?: string; label?: string; message: string }): Promise<SendResult> {
    const tasks = this.deps.taskService.list()
    const target = tasks.find((t) => t.id === input.to)
    if (!target) throw new Error(`Task not found: ${input.to}. Use list_tasks to get valid task IDs.`)
    if (target.status !== 'doing') {
      // 止めたセッションに積むと、再開したときに急に届いてしまう
      throw new Error(`Task is not running (status: ${target.status}). Messages can only be sent to doing tasks.`)
    }
    if (input.from && input.from === input.to) throw new Error('Cannot send a message to yourself.')
    const sender = input.from ? tasks.find((t) => t.id === input.from) : undefined
    const text = input.label
      ? `[ToRide] ${input.label}:\n${input.message}`
      : formatMessage(input.message, sender, input.from)

    const provider = this.deps.getProvider(target)
    if (provider.queueMessage) {
      if (!target.sessionId) {
        throw new Error('The target session has not reported its session ID yet. Retry in a few seconds.')
      }
      if (this.deps.isAwaitingHandoff(target.id)) {
        // codex queue は旧セッションに積まれ、新セッションには届かない
        throw new Error('The target task is rotating its session. Retry after the rotation finishes (get_rotation_status).')
      }
      const result = await provider.queueMessage(target.sessionId, text)
      if (!result.ok) throw new Error(result.reason)
      return { status: 'queued' }
    }

    if (!this.deps.stopHookService.supportsMailbox()) {
      throw new Error(
        'The installed Stop Hook (~/.claude/hooks/stop.sh) is outdated and cannot deliver messages. ' +
          'Ask the user to reinstall it from the ToRide settings screen.'
      )
    }
    const box = this.mailboxes.get(target.id) ?? []
    box.push({ text, at: Date.now() })
    this.mailboxes.set(target.id, box)
    // 新しく届いたら、あきらめていた宛先にももう一度合図を試す
    this.nudgeCount.delete(target.id)
    this.schedulePoll()

    if (!this.isIdle(target.id)) return { status: 'pending' }
    return this.nudge(target)
  }

  /** 受信箱を空にして中身を返す（MCP の read_messages） */
  read(taskId: string): string[] {
    const box = this.mailboxes.get(taskId) ?? []
    this.emptyMailbox(taskId)
    return box.map((m) => m.text)
  }

  /** タスクが終わったら受信箱を捨てる（endTaskSession） */
  clear(taskId: string): void {
    const dropped = this.mailboxes.get(taskId)?.length ?? 0
    if (dropped > 0) console.log(`[TaskMessageService] dropped ${dropped} message(s) for ${taskId}`)
    this.emptyMailbox(taskId)
    this.lastStopAt.delete(taskId)
    this.nudging.delete(taskId)
  }

  private emptyMailbox(taskId: string): void {
    this.mailboxes.delete(taskId)
    this.lastNudgeAt.delete(taskId)
    this.nudgeCount.delete(taskId)
    this.draftHeldSince.delete(taskId)
    this.warned.delete(taskId)
  }

  private onStop(taskId: string): string | null {
    const box = this.mailboxes.get(taskId)
    // handoff を書かせている間に渡すと、旧セッションと一緒に捨てられる。受信箱は新セッションの Stop まで持ち越す
    if (!box?.length || this.deps.isAwaitingHandoff(taskId)) {
      this.lastStopAt.set(taskId, Date.now())
      return null
    }
    this.emptyMailbox(taskId)
    const body = box.map((m) => m.text).join('\n\n---\n\n')
    return JSON.stringify({ decision: 'block', reason: `${DELIVERY_PREFIX}\n\n${body}` })
  }

  private getActivity(taskId: string): AgentActivity | null {
    const shellPid = this.deps.terminalService.getPid(taskId)
    const task = this.deps.taskService.list().find((t) => t.id === taskId)
    if (!shellPid || !task) return null
    return this.deps.getProvider(task).getActivity?.({ shellPid, sessionId: task.sessionId }) ?? null
  }

  /**
   * 入力待ちか。エージェントの状態が取れればそれを使い、取れなければ
   * 「Stop hook が来たあと誰も入力していない」ことから推測する。
   * 承認待ちや AskUserQuestion の表示中は、どちらの方法でも false になり受信箱で待つ
   */
  private isIdle(taskId: string): boolean {
    if (!this.deps.terminalService.hasSession(taskId)) return false
    if (this.deps.isAwaitingHandoff(taskId)) return false
    const activity = this.getActivity(taskId)
    if (activity) return activity === 'idle'
    const stoppedAt = this.lastStopAt.get(taskId) ?? 0
    return stoppedAt > 0 && stoppedAt > this.deps.terminalService.getLastWriteAt(taskId)
  }

  /**
   * 受信箱が空になるまで、入力待ちになったかを見に行く。
   * 中断・APIエラー・再開直後は Stop hook が来ないまま入力待ちになるので、Stop hook だけを待つと届かない
   */
  private schedulePoll(): void {
    if (this.pollTimer || this.mailboxes.size === 0) return
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      void this.poll()
        .catch((e) => console.error('[TaskMessageService] poll failed:', e))
        .finally(() => this.schedulePoll())
    }, POLL_INTERVAL_MS)
    this.pollTimer.unref?.()
  }

  private async poll(): Promise<void> {
    const tasks = this.deps.taskService.list()
    await Promise.all(
      [...this.mailboxes.keys()].map(async (taskId) => {
        const task = tasks.find((t) => t.id === taskId)
        if (task?.status === 'doing' && this.isIdle(taskId)) await this.nudge(task)
      })
    )
  }

  private warnOnce(task: RuntimeTask, title: string, body: string): void {
    if (this.warned.has(task.id)) return
    this.warned.add(task.id)
    this.deps.notify({
      category: 'session',
      level: 'warning',
      title: `${title}: ${task.title}`,
      body,
      navigation: { type: 'task', taskId: task.id },
    })
  }

  /** 書きかけの後ろに合図を足すと、書きかけごと送信してしまうので待つ */
  private holdForDraft(task: RuntimeTask): SendResult {
    const since = this.draftHeldSince.get(task.id) ?? Date.now()
    this.draftHeldSince.set(task.id, since)
    if (Date.now() - since >= DRAFT_WARN_MS) {
      this.warnOnce(
        task,
        'メッセージが届いています',
        '入力欄に書きかけがありそうなので、合図を送らずに待っています。書きかけを送信するか、Esc を2回押して消すと届きます'
      )
    }
    return { status: 'pending', note: 'The target seems to have an unsent draft in its input box. The message stays in the mailbox.' }
  }

  /**
   * 入力待ちのセッションに、受信箱を読ませる1行の合図を送る。
   * 本文を直接書かないのは、長い本文は TUI が [Pasted text ...] に畳んでエコーを確かめられないため。
   * 合図のターンで read_messages を呼ばなくても、そのターンの Stop hook で本文が渡る
   */
  private async nudge(task: RuntimeTask): Promise<SendResult> {
    if (this.nudging.has(task.id)) return { status: 'pending' }
    if (Date.now() - (this.lastNudgeAt.get(task.id) ?? 0) < NUDGE_COOLDOWN_MS) return { status: 'pending' }
    const { terminalService } = this.deps
    if (terminalService.hasDraft(task.id)) return this.holdForDraft(task)
    this.draftHeldSince.delete(task.id)

    const attempts = this.nudgeCount.get(task.id) ?? 0
    if (attempts >= MAX_NUDGES) {
      this.warnOnce(
        task,
        'メッセージの合図を送れませんでした',
        '合図を送っても受信箱が読まれませんでした。ターミナルを確認してください。メッセージは受信箱に残っています'
      )
      return { status: 'pending', note: 'The target did not react to the notice. The message stays in the mailbox.' }
    }
    this.nudgeCount.set(task.id, attempts + 1)
    this.nudging.add(task.id)
    let buffer = ''
    const unsub = terminalService.onData(task.id, (data) => {
      buffer = (buffer + stripAnsi(data)).slice(-ECHO_BUFFER_LEN)
    })
    try {
      // エコー照合に使う ASCII の目印を最後に置く（日本語は全角幅で折り返し位置がずれるため照合に使わない）
      const marker = `[toride-msg:${randomBytes(4).toString('hex')}]`
      const notice = `[ToRide] 受信箱にメッセージが届いています。ToRide の read_messages を task_id="${task.id}" で呼んで読み、書かれている依頼に従って対応してください ${marker}`
      const payload = this.deps.getProvider(task).pasteInput ? `\x1b[200~${notice}\x1b[201~` : notice
      // ここから write までの間に await を挟まない（前の出力が混ざってエコー照合が偽陽性になる）
      terminalService.write(task.id, payload)
      const deadline = Date.now() + ECHO_TIMEOUT_MS
      let echoed = false
      while (!echoed && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, ECHO_WAIT_MS))
        echoed = normalize(buffer).includes(normalize(marker))
      }
      if (!terminalService.hasSession(task.id)) return { status: 'pending' }
      const activity = this.getActivity(task.id)
      // エコーを待つ間にターンやダイアログが始まっていたら Enter を送らない
      if (echoed && (activity === null || activity === 'idle')) {
        terminalService.write(task.id, '\r')
        this.lastNudgeAt.set(task.id, Date.now())
        return { status: 'notified' }
      }
      if (activity === 'idle') {
        // 入力待ちのままなら、書いた合図を消して次の poll でやり直す
        terminalService.write(task.id, CLEAR_NOTICE)
      } else {
        this.warnOnce(
          task,
          'メッセージの合図を送れませんでした',
          '入力欄に表示されたか確認できなかったため Enter を送っていません。ターミナルを確認してください。メッセージは受信箱に残っています'
        )
      }
      return { status: 'pending', note: 'Could not confirm the notice reached the input box. The message stays in the mailbox.' }
    } finally {
      unsub()
      this.nudging.delete(task.id)
    }
  }
}

function formatMessage(body: string, sender: RuntimeTask | undefined, fromId: string | undefined): string {
  if (!fromId) return `[ToRide] 送信元不明のメッセージ:\n${body}`
  const name = sender ? `タスク「${sender.title}」(id: ${fromId})` : `タスク (id: ${fromId})`
  return `[ToRide] ${name} からのメッセージ:\n${body}\n\n（返信するときは ToRide の send_to_task で to="${fromId}" を指定する）`
}
