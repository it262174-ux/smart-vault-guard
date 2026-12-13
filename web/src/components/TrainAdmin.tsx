import { useCallback, useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { Icon } from './Icon'
import type { DeviceLite } from './GuardAdmin'
import type { TrainJob } from './TrainJob'

// ============================================================
// 管理画面「アドバンス AI」：Colab の準備と、学習の記録
//   Colab には「学習用アカウント（role = trainer）」でログインさせる。管理者のパスワードは Colab に入れない
// ============================================================

type Row = TrainJob & { device_id: string }

const COLAB_URL = (import.meta.env.VITE_COLAB_URL as string | undefined) ?? ''
const SUPABASE_URL = (import.meta.env.VITE_SUPABASE_URL as string | undefined) ?? ''
const SUPABASE_KEY = (import.meta.env.VITE_SUPABASE_KEY as string | undefined) ?? '' // 公開してよいキー（publishable）

const STATUS: Record<TrainJob['status'], { text: string; cls: string }> = {
  QUEUED: { text: '待っている', cls: 'borrowed' },
  RUNNING: { text: '学習中', cls: 'online' },
  DONE: { text: '完了', cls: 'present' },
  FAILED: { text: '失敗', cls: 'missing' },
  CANCELED: { text: '取り消し', cls: '' },
}

export function TrainAdmin({ role, devices }: { role: 'admin' | 'teacher'; devices: DeviceLite[] }) {
  const [jobs, setJobs] = useState<Row[]>([])
  const [msg, setMsg] = useState('')
  const [secret, setSecret] = useState<{ email: string; password: string } | null>(null)
  const [making, setMaking] = useState(false)

  const load = useCallback(async () => {
    const { data, error } = await supabase
      .from('train_jobs')
      .select('id, device_id, status, map50, message, created_at, finished_at')
      .order('id', { ascending: false })
      .limit(10)
    if (error) setMsg('エラー：' + error.message)
    else setJobs((data ?? []) as Row[])
  }, [])

  useEffect(() => {
    void load()
    const timer = setInterval(() => void load(), 10_000)
    return () => clearInterval(timer)
  }, [load])

  async function makeTrainer() {
    setMaking(true)
    setMsg('')
    const { data, error } = await supabase.functions.invoke('accounts', { body: { action: 'trainer' } })
    setMaking(false)
    if (error || !data?.email) {
      setMsg('作れませんでした。Edge Function「accounts」がデプロイされているか確認してください')
      return
    }
    setSecret({ email: data.email as string, password: data.password as string })
  }

  const deviceName = (id: string) => devices.find((d) => d.id === id)?.name ?? '—'

  return (
    <>
      <section className="card stack">
        <h2>
          <Icon name="cpu" />
          Colab で自動学習（アドバンス AI）
        </h2>
        <ol className="small" style={{ margin: 0, paddingLeft: 20 }}>
          <li>見張りスマホの「アドバンス」タブで、データを作って「Colab で自動学習する」を押す</li>
          <li>
            PC で Colab のノートブック（ml/svg_yolo_auto.ipynb）を開き、「ランタイム → すべてのセルを実行」
            {COLAB_URL && (
              <>
                {' '}
                →{' '}
                <a href={COLAB_URL} target="_blank" rel="noopener noreferrer">
                  Colab を開く
                </a>
              </>
            )}
          </li>
          <li>10〜15 分で学習が終わると LINE に届く → スマホで「新しいモデルを読み込む」</li>
        </ol>

        {role === 'admin' && (
          <>
            <h3>最初に 1 回だけ：Colab のシークレット</h3>
            <p className="muted small" style={{ margin: 0 }}>
              Colab の左の 🔑（シークレット）に、下の 4 つを入れて「ノートブックからのアクセス」を ON にします。パスワードはこの画面を閉じると二度と出ません（作り直すと前のものは使えなくなります）。
            </p>
            {!secret ? (
              <button className="secondary" onClick={() => void makeTrainer()} disabled={making}>
                <Icon name="lock" size={16} />
                {making ? '作成中…' : 'Colab 用のアカウントを作る（作り直す）'}
              </button>
            ) : (
              <div className="secret-box">
                <span className="small">
                  SVG_URL：<code>{SUPABASE_URL}</code>
                </span>
                <span className="small">
                  SVG_KEY：<code>{SUPABASE_KEY}</code>
                </span>
                <span className="small">
                  SVG_EMAIL：<code>{secret.email}</code>
                </span>
                <span className="small">
                  SVG_PASSWORD：<code>{secret.password}</code>
                </span>
                <span className="small warn">⚠️ パスワードはスクリーンショット・チャット・GitHub に貼らないでください。Colab のシークレットだけに入れます。</span>
                <button className="secondary" onClick={() => setSecret(null)}>
                  入れ終わったので閉じる
                </button>
              </div>
            )}
          </>
        )}
        {msg && <p className="small">{msg}</p>}
      </section>

      <section className="card">
        <h2>
          <Icon name="flask" />
          学習の記録
        </h2>
        {jobs.length === 0 ? (
          <p className="muted">まだ学習の依頼はありません</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>見張りスマホ</th>
                <th>状態</th>
                <th>mAP50</th>
                <th>依頼した時刻</th>
              </tr>
            </thead>
            <tbody>
              {jobs.map((j) => {
                const st = STATUS[j.status]
                return (
                  <tr key={j.id}>
                    <td className="num">{j.id}</td>
                    <td>{deviceName(j.device_id)}</td>
                    <td>
                      <span className={'badge ' + st.cls} title={j.message ?? undefined}>
                        {st.text}
                      </span>
                    </td>
                    <td className="num">{j.map50 === null ? '—' : j.map50.toFixed(3)}</td>
                    <td className="num">{new Date(j.created_at).toLocaleString('ja-JP')}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </section>
    </>
  )
}
