import { useEffect, useState } from 'react'
import type { AgentId, AgentInfo, AppSettings, SecretaryConfig } from '../../types/ipc'
import { DEFAULT_AGENT_ID } from '../../utils/agent'
import { resolveSecretaryAgent } from '../../utils/secretary'

const selectClass =
  'w-full px-3 py-1.5 bg-gray-700 border border-gray-600 rounded text-sm text-white focus:outline-none focus:border-blue-500'

type Props = {
  agents: AgentInfo[]
  settings: AppSettings
  setSettings: React.Dispatch<React.SetStateAction<AppSettings>>
}

/** 秘書セッションのエージェント・モデル・追加の指示 */
export default function SecretarySettings({ agents, settings, setSettings }: Props) {
  const agent = settings.secretary?.agent ?? DEFAULT_AGENT_ID
  const model = settings.secretary?.model ?? ''
  const [models, setModels] = useState<string[]>([])

  useEffect(() => {
    let cancelled = false
    setModels([])
    window.api.claude
      .listModels(agent)
      .then((list) => {
        if (!cancelled) setModels(list)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [agent])

  const update = (patch: Partial<SecretaryConfig>) =>
    setSettings((prev) => ({ ...prev, secretary: { ...prev.secretary, ...patch } }))

  const agentOptions = agents.length > 0 ? agents : [{ id: DEFAULT_AGENT_ID, displayName: 'Claude' }]
  const defaultModel = resolveSecretaryAgent({ secretary: { agent } }).model ?? `${agent} の既定モデル`
  // 一覧の取得前や、一覧から消えたモデルでも、保存済みの値を表示できるようにする
  const modelOptions = [...new Set([...models, ...(model ? [model] : [])])].filter((m) => m !== 'default')

  return (
    <section>
      <h2 className="text-sm font-semibold text-gray-300 mb-2">秘書</h2>
      <p className="text-xs text-gray-500 mb-3">
        ダッシュボードの「秘書」ボタンで開く、全リポジトリ共通の窓口です。変更は、次に秘書を起動したときか「新しい会話」を押したときに反映されます。
      </p>
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-xs text-gray-400 mb-1">エージェント</label>
            <select
              value={agent}
              // モデル名はエージェントごとに違うので、切り替えたら既定に戻す
              onChange={(e) => update({ agent: e.target.value as AgentId, model: undefined })}
              className={selectClass}
            >
              {agentOptions.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.displayName}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs text-gray-400 mb-1">モデル</label>
            <select
              value={model}
              onChange={(e) => update({ model: e.target.value || undefined })}
              className={selectClass}
            >
              <option value="">既定（{defaultModel}）</option>
              {modelOptions.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div>
          <label className="block text-xs text-gray-400 mb-1">追加の指示</label>
          <textarea
            value={settings.secretary?.instructions ?? ''}
            onChange={(e) => update({ instructions: e.target.value })}
            placeholder="例: 「管理画面」は mep-frontend のこと。レビューは codex に任せる"
            rows={5}
            className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded text-sm text-white placeholder-gray-500 focus:outline-none focus:border-blue-500 resize-y font-mono"
          />
          <p className="text-[11px] text-gray-500 mt-1">既定の指示の末尾に足されます。</p>
        </div>
      </div>
    </section>
  )
}
