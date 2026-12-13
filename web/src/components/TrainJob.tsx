import { useCallback, useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { Icon } from './Icon'

// ============================================================
// アドバンス AI を「ボタン 1 つ」で学習する（見張りスマホ側）
//   ① データ ZIP を Storage の datasets/<端末 ID>/dataset.zip に上げる
//   ② 学習の依頼（train_jobs）を出す
//   ③ PC の Colab が依頼を取って学習し、models/<端末 ID>/ にモデルを置く
//   ④ ここで「新しいモデルを読み込む」
// ============================================================

export type TrainJob = {
  id: number
  status: 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED' | 'CANCELED'
  map50: number | null
  message: string | null
  created_at: string
  finished_at: string | null
}

const MAX_MB = 50 // Storage の上限（無料プランの 1 ファイル）

export function useTrainJob(userId: string) {
  const [job, setJob] = useState<TrainJob | null>(null)
  const [uploading, setUploading] = useState(false)
  const [msg, setMsg] = useState('')

  const load = useCallback(async () => {
    const { data, error } = await supabase
      .from('train_jobs')
      .select('id, status, map50, message, created_at, finished_at')
      .eq('device_id', userId)
      .order('id', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (!error) setJob((data as TrainJob | null) ?? null)
  }, [userId])

  useEffect(() => {
    void load()
  }, [load])

  // 待っている・学習中のあいだは 10 秒ごとに見直す
  const active = job?.status === 'QUEUED' || job?.status === 'RUNNING'
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => void load(), 10_000)
    return () => clearInterval(timer)
  }, [active, load])

  async function start(zip: Blob) {
    if (zip.size > MAX_MB * 1024 * 1024) {
      setMsg(`ZIP が大きすぎます（${MAX_MB}MB まで）。撮る枚数を減らしてください`)
      return
    }
    setUploading(true)
    setMsg('アップロード中…')
    const up = await supabase.storage.from('datasets').upload(`${userId}/dataset.zip`, zip, { upsert: true, contentType: 'application/zip' })
    if (up.error) {
      setUploading(false)
      setMsg('アップロードできませんでした：' + up.error.message)
      return
    }
    const { error } = await supabase.rpc('create_train_job')
    setUploading(false)
    if (error) {
      setMsg('依頼できませんでした：' + error.message)
      return
    }
    setMsg('')
    void load()
  }

  return { job, uploading, msg, active, start }
}

export type Train = ReturnType<typeof useTrainJob>

const STATUS: Record<TrainJob['status'], { text: string; cls: string }> = {
  QUEUED: { text: 'Colab を待っています', cls: 'borrowed' },
  RUNNING: { text: 'Colab で学習中…', cls: 'online' },
  DONE: { text: '学習が終わりました', cls: 'present' },
  FAILED: { text: '失敗しました', cls: 'missing' },
  CANCELED: { text: '取り消しました', cls: '' },
}

// 学習の状態と「新しいモデルを読み込む」ボタン
export function TrainStatus({ t, onReload, usingMine }: { t: Train; onReload: () => void; usingMine: boolean }) {
  const j = t.job
  if (!j) return null
  const st = STATUS[j.status]
  return (
    <div className="stack" style={{ gap: 6 }}>
      <p className="row" style={{ margin: 0, alignItems: 'center' }}>
        <span className={'badge ' + st.cls}>{st.text}</span>
        <span className="small muted">
          依頼 #{j.id}・{new Date(j.created_at).toLocaleString('ja-JP')}
          {j.map50 !== null && `・mAP50 ${j.map50.toFixed(3)}`}
        </span>
      </p>
      {j.status === 'QUEUED' && (
        <p className="small" style={{ margin: 0 }}>
          PC で Colab のノートブックを開いて「ランタイム → すべてのセルを実行」を押してください。あとは自動です（10〜15 分）。
        </p>
      )}
      {j.status === 'FAILED' && j.message && <p className="error small" style={{ margin: 0 }}>{j.message}</p>}
      {j.status === 'DONE' && (
        <button onClick={onReload}>
          <Icon name="check" size={16} />
          {usingMine ? '新しいモデルを読み込み直す' : '新しいモデルを読み込む'}
        </button>
      )}
    </div>
  )
}
