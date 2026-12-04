import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'

type DeviceRow = { name: string; kind: string; status: string }

// 端末モードの仮画面（ステップ 4b でカメラと自動 heartbeat を追加する）
export default function DeviceHome({ userId }: { userId: string }) {
  const [device, setDevice] = useState<DeviceRow | null>(null)
  const [message, setMessage] = useState('')

  useEffect(() => {
    supabase
      .from('devices')
      .select('name, kind, status')
      .eq('id', userId)
      .maybeSingle()
      .then(({ data, error }) => {
        if (error) setMessage('エラー：' + error.message)
        else if (!data) setMessage('この端末は devices テーブルに登録されていません')
        else setDevice(data as DeviceRow)
      })
  }, [userId])

  async function sendHeartbeat() {
    const { data, error } = await supabase.rpc('device_heartbeat', {
      p_brightness: 128,
      p_frame_diff: 1,
    })
    setMessage(
      error
        ? 'エラー：' + error.message
        : `heartbeat 送信 OK（サーバー時刻 ${new Date(data as string).toLocaleTimeString('ja-JP')}）`,
    )
  }

  return (
    <main className="page narrow">
      <h1>{device ? device.name : '端末'}</h1>
      <p className="muted">
        {device ? `種類：${device.kind === 'ENTRANCE' ? '入口（顔認証）' : '棚（備品監視）'}` : '読み込み中…'}
      </p>
      <section className="card stack">
        <button onClick={sendHeartbeat} disabled={!device}>
          heartbeat を送る（テスト）
        </button>
        {message && <p>{message}</p>}
      </section>
    </main>
  )
}
