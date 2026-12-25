import type { AgentActivity } from '../agents/types'

// xterm が人の操作なしに（またはマウスを動かしただけで）PTY へ送るもの。
// マウスの報告 / フォーカスの通知 / 端末への問い合わせの応答
const NON_INPUT =
  /\x1b\[<[\d;]*[Mm]|\x1b\[M[\s\S]{3}|\x1b\[[IO]|\x1b\[[?>=][\d;]*[cnu]|\x1b\[\d+;\d+R|\x1b\[\?[\d;]*\$y|\x1b\[[\d;]*[nt]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\/g

/** 人の入力だけを残す */
export const stripTerminalReports = (data: string): string => data.replace(NON_INPUT, '')

/** 履歴の呼び出しや候補の確定など、何文字入ったか分からないときに足す長さ */
const UNKNOWN_LENGTH = 1000
/** Ctrl+U は折り返した表示の1行分しか消さない。何回で空になるかの見積もりに使う、1行の文字数の下限 */
const MIN_CHARS_PER_ROW = 20

/**
 * 入力欄に書きかけがありそうかを、書き込んだキーから見積もる。
 * 書きかけの後ろに合図を足して送信しないために使う。確信が持てないときは「ある」に倒す
 */
export class DraftTracker {
  private length = 0
  private newlines = 0
  private submitted = { length: 0, newlines: 0 }
  private kills = 0
  private lastKey = ''

  get hasDraft(): boolean {
    return this.length > 0
  }

  /** input は stripTerminalReports を通したもの */
  feed(input: string, activity: AgentActivity | null): void {
    // ダイアログでの選択（数字キー・矢印・Enter）は入力欄に入らない
    if (activity === 'waiting') return
    // 状態が取れないのは TUI が立ち上がる前で、書き込み先はシェル（起動コマンドなど）
    if (activity === null) return
    const keys = input.match(/\x1b\[200~[\s\S]*?\x1b\[201~|\x1b\[[\d;]*[~A-Za-z]|\x1bO[A-Z]|\x1b[^\x1b[O]|[\s\S]/gu) ?? []
    for (const key of keys) {
      this.feedKey(key, activity)
      this.lastKey = key
    }
  }

  private feedKey(key: string, activity: AgentActivity): void {
    if (key === '\x15') {
      this.kills += 1
      const rows = Math.floor(this.length / MIN_CHARS_PER_ROW) + this.newlines * 2 + 1
      if (this.kills >= rows) this.clear()
      return
    }
    this.kills = 0
    if (key.startsWith('\x1b[200~')) {
      const text = key.slice(6, -6)
      this.length += text.length
      this.newlines += text.match(/\r\n?|\n/g)?.length ?? 0
    } else if (key === '\x1b\r' || key === '\n' || (key === '\r' && this.lastKey === '\\')) {
      // Option+Enter / Ctrl+J / 行末の \ のあとの Enter は送信ではなく改行
      this.length += 1
      this.newlines += 1
    } else if (key === '\r') {
      if (this.length > 0) this.submitted = { length: this.length, newlines: this.newlines }
      this.clear()
    } else if (key === '\x1b' || key === '\x03') {
      if (activity === 'busy') {
        // 返答が始まる前に中断すると、送ったプロンプトが入力欄に戻る
        this.length = Math.max(this.length, this.submitted.length || UNKNOWN_LENGTH)
        this.newlines = Math.max(this.newlines, this.submitted.newlines)
      } else if (key === '\x03' || this.lastKey === '\x1b') {
        this.clear()
      }
    } else if (key === '\x7f' || key === '\b') {
      this.length = Math.max(0, this.length - 1)
      if (this.length === 0) this.newlines = 0
    } else if (/^(\x1b\[[ABC]|\x1bO[ABC]|[\t\x0e\x10\x12\x19])$/.test(key)) {
      this.length += UNKNOWN_LENGTH
    } else if (!key.startsWith('\x1b') && key >= ' ') {
      this.length += key.length
    }
  }

  private clear(): void {
    this.length = 0
    this.newlines = 0
    this.kills = 0
  }
}
