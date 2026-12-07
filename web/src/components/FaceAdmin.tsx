import { useEffect, useRef, useState, type FormEvent } from 'react'
import { supabase } from '../lib/supabase'
import { meanEmbedding, yaw, type Face } from '../ml/face'
import type { FaceEngine } from '../ml/faceRuntime'
import { Icon } from './Icon'

export type PersonRow = {
  id: string
  student_no: string
  display_name: string
  role: string
  consent_at: string
  delete_after: string | null
}

const ROLE_LABEL: Record<string, string> = { STUDENT: '学生', TEACHER: '先生', ADMIN: '管理者' }
const SAMPLES = 5 // 登録のときは 5 回測って平均（本人確認より丁寧に）
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// 登録者の一覧と、顔の登録（管理者だけ）
export function FaceAdmin({ role, people, onChanged }: { role: 'admin' | 'teacher'; people: PersonRow[]; onChanged: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const engineRef = useRef<FaceEngine | null>(null)
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState('')
  const [face, setFace] = useState<{ f: Face; W: number; H: number; ok: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [no, setNo] = useState('')
  const [name, setName] = useState('')
  const [personRole, setPersonRole] = useState('STUDENT')
  const [deleteAfter, setDeleteAfter] = useState('')
  const [consent, setConsent] = useState(false)

  // 登録できる顔か（1 人・近い・正面）
  function check(faces: Face[], W: number): { f: Face | null; ok: boolean; hint: string } {
    const f = [...faces].sort((a, b) => b.w * b.h - a.w * a.h)[0] ?? null
    if (!f) return { f, ok: false, hint: '顔が見つかりません' }
    if (faces.filter((x) => x.w >= W * 0.15).length > 1) return { f, ok: false, hint: '1 人だけ映るようにしてください' }
    if (f.w < W * 0.2) return { f, ok: false, hint: 'もう少し近づいてください' }
    if (Math.abs(yaw(f)) >= 0.12) return { f, ok: false, hint: '正面を向いてください' }
    return { f, ok: true, hint: 'OK：この顔で登録できます' }
  }

  async function openCamera() {
    setMsg('')
    setStatus('カメラと顔認証のモデルを準備中…')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false })
      streamRef.current = stream
      setOpen(true) // 映像は下の useEffect で <video> につなぐ
      if (!engineRef.current) engineRef.current = await (await import('../ml/faceRuntime')).loadFace()
      setStatus('')
    } catch (e) {
      setStatus('')
      setMsg('カメラを開けませんでした：' + (e instanceof Error ? e.message : String(e)))
      closeCamera()
    }
  }

  function closeCamera() {
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    setOpen(false)
    setFace(null)
  }
  useEffect(() => () => streamRef.current?.getTracks().forEach((t) => t.stop()), [])

  // <video> が画面に出てから、カメラの映像をつなぐ
  useEffect(() => {
    const v = videoRef.current
    if (!open || !v || !streamRef.current) return
    v.srcObject = streamRef.current
    v.play().catch(() => undefined)
  }, [open])

  // カメラが開いている間、顔の状態を表示する
  useEffect(() => {
    if (!open) return
    let ticking = false
    const timer = setInterval(async () => {
      const e = engineRef.current
      const v = videoRef.current
      if (!e || !v || ticking || busy) return
      ticking = true
      try {
        const r = await e.detect(v)
        if (!r) return
        const c = check(r.faces, r.width)
        setFace(c.f ? { f: c.f, W: r.width, H: r.height, ok: c.ok } : null)
        setStatus(c.hint)
      } finally {
        ticking = false
      }
    }, 300)
    return () => clearInterval(timer)
  }, [open, busy])

  async function enroll(ev: FormEvent<HTMLFormElement>) {
    ev.preventDefault()
    const e = engineRef.current
    const v = videoRef.current
    if (!e || !v || busy) return
    setBusy(true)
    setMsg('')
    try {
      // 正面の顔を 5 回測る（最大 20 回ためす）
      const samples: Float32Array[] = []
      for (let i = 0; i < 20 && samples.length < SAMPLES; i++) {
        const r = await e.detect(v)
        const c = r ? check(r.faces, r.width) : null
        if (c?.ok && c.f) samples.push(await e.embed(v, c.f))
        await sleep(150)
      }
      if (samples.length < SAMPLES) {
        setMsg('顔をうまく測れませんでした。1 人で、正面を向いて、もう一度お願いします')
        return
      }
      const { error } = await supabase.rpc('enroll_person', {
        p_student_no: no.trim(),
        p_display_name: name.trim(),
        p_role: personRole,
        p_embedding: Array.from(meanEmbedding(samples)),
        p_consent: consent,
        p_delete_after: deleteAfter || null,
      })
      if (error) {
        setMsg('登録できませんでした：' + error.message)
        return
      }
      setMsg(`「${name.trim()}」さんを登録しました`)
      setNo('')
      setName('')
      setDeleteAfter('')
      setConsent(false)
      closeCamera()
      onChanged()
    } finally {
      setBusy(false)
    }
  }

  async function remove(p: PersonRow) {
    if (!window.confirm(`「${p.display_name}」さんの登録と顔データを削除します。よろしいですか？`)) return
    const { error } = await supabase.rpc('delete_person', { p_person_id: p.id })
    setMsg(error ? '削除できませんでした：' + error.message : `「${p.display_name}」さんを削除しました`)
    onChanged()
  }

  const formOk = /^[A-Za-z0-9_-]{1,32}$/.test(no.trim()) && name.trim().length > 0 && consent && face?.ok === true

  return (
    <section className="card stack">
      <h2>
        <Icon name="scanFace" />
        顔の登録者
      </h2>
      <p className="muted small">
        写真は保存しません。顔の特徴（128 個の数字）だけを保存し、照合はサーバーの中だけで行います。先生も端末も顔データは読めません。
      </p>
      {people.length === 0 ? (
        <p className="muted">まだ登録者はいません</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>学籍番号</th>
              <th>名前</th>
              <th>役割</th>
              <th>同意日</th>
              <th>削除予定日</th>
              {role === 'admin' && <th></th>}
            </tr>
          </thead>
          <tbody>
            {people.map((p) => (
              <tr key={p.id}>
                <td>{p.student_no}</td>
                <td>{p.display_name}</td>
                <td>{ROLE_LABEL[p.role] ?? p.role}</td>
                <td>{new Date(p.consent_at).toLocaleDateString('ja-JP')}</td>
                <td>{p.delete_after ?? '—'}</td>
                {role === 'admin' && (
                  <td>
                    <button className="secondary" onClick={() => void remove(p)}>
                      削除
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {role === 'admin' && (
        <form className="stack enroll" onSubmit={enroll}>
          <h3>顔を登録する</h3>
          <div className="row">
            <input placeholder="学籍番号（例 JF1001）" value={no} onChange={(e) => setNo(e.currentTarget.value)} />
            <input placeholder="名前" value={name} onChange={(e) => setName(e.currentTarget.value)} />
          </div>
          <div className="row">
            <select value={personRole} onChange={(e) => setPersonRole(e.currentTarget.value)}>
              <option value="STUDENT">学生</option>
              <option value="TEACHER">先生</option>
              <option value="ADMIN">管理者</option>
            </select>
            <label className="small">
              削除予定日（卒業日など）
              <input type="date" value={deleteAfter} onChange={(e) => setDeleteAfter(e.currentTarget.value)} />
            </label>
          </div>
          <label className="check small">
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.currentTarget.checked)} />
            本人に説明し、顔の特徴データを保存することに同意をもらいました（いつでも削除できます）
          </label>

          {!open ? (
            <button type="button" className="secondary" onClick={() => void openCamera()}>
              カメラを開く
            </button>
          ) : (
            <>
              <div className="camera-wrap mirror enroll-cam">
                <video ref={videoRef} muted playsInline />
                <div className="face-overlay">
                  <div className="face-guide" />
                  {face && (
                    <div
                      className={'face-box' + (face.ok ? ' active' : '')}
                      style={{
                        left: `${(1 - (face.f.x + face.f.w) / face.W) * 100}%`,
                        top: `${(face.f.y / face.H) * 100}%`,
                        width: `${(face.f.w / face.W) * 100}%`,
                        height: `${(face.f.h / face.H) * 100}%`,
                      }}
                    />
                  )}
                </div>
              </div>
              <div className="row">
                <button type="submit" disabled={!formOk || busy}>
                  {busy ? '測定中…' : 'この顔で登録'}
                </button>
                <button type="button" className="secondary" onClick={closeCamera} disabled={busy}>
                  カメラを閉じる
                </button>
              </div>
            </>
          )}
          {status && <p className={face?.ok ? 'small ok' : 'small muted'}>{status}</p>}
        </form>
      )}
      {msg && <p className="small">{msg}</p>}
    </section>
  )
}
