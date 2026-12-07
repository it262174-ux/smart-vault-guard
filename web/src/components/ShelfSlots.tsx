import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { supabase } from '../lib/supabase'
import { presenceText, type Presence } from './ShelfModel'
import { Icon } from './Icon'

// 枠の座標は、映像の幅・高さを 1 とした割合（0〜1）
export type Slot = { x: number; y: number; w: number; h: number }

export type ShelfItem = {
  id: string
  display_name: string
  class_name: string
  slot: Slot | null
  device_id: string | null
  status: string
}

const MIN_SIZE = 0.03 // 小さすぎる枠は保存しない
const clamp = (v: number) => Math.min(1, Math.max(0, v))

// 棚スマホの「定位置の枠」を読み書きする
export function useShelfSlots(deviceId: string) {
  const [items, setItems] = useState<ShelfItem[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [draft, setDraft] = useState<Slot | null>(null)
  const [message, setMessage] = useState('')

  const reload = useCallback(async () => {
    const { data, error } = await supabase
      .from('items')
      .select('id, display_name, class_name, slot, device_id, status')
      .order('class_name')
    if (error) setMessage('備品の読み込みエラー：' + error.message)
    else setItems((data ?? []) as ShelfItem[])
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  // 管理画面で備品が増えた・枠が変わったら、すぐに読み直す
  useEffect(() => {
    const channel = supabase
      .channel('shelf-items-' + deviceId)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'items' }, () => void reload())
      .subscribe()
    return () => {
      void supabase.removeChannel(channel)
    }
  }, [deviceId, reload])

  function select(itemId: string | null) {
    setSelectedId(itemId)
    setDraft(null)
    setMessage('')
  }

  async function save() {
    if (!selectedId || !draft) return
    if (draft.w < MIN_SIZE || draft.h < MIN_SIZE) {
      setMessage('枠が小さすぎます。もう少し大きく囲んでください')
      return
    }
    const { error } = await supabase.rpc('set_item_slot', { p_item_id: selectedId, p_slot: draft })
    if (error) {
      setMessage('保存できませんでした：' + error.message)
      return
    }
    setSelectedId(null)
    setDraft(null)
    setMessage('枠を保存しました')
    await reload()
  }

  async function clear(itemId: string) {
    const { error } = await supabase.rpc('set_item_slot', { p_item_id: itemId, p_slot: null })
    if (error) {
      setMessage('消せませんでした：' + error.message)
      return
    }
    setMessage('枠を消しました')
    await reload()
  }

  const mine = items.filter((it) => it.slot !== null && it.device_id === deviceId)

  return { items, mine, selectedId, draft, setDraft, message, select, save, clear }
}

export type ShelfState = ReturnType<typeof useShelfSlots>

// 映像の上に重ねて、枠を表示・描画する層
export function SlotOverlay({ shelf, presence = {} }: { shelf: ShelfState; presence?: Record<string, Presence> }) {
  const start = useRef<{ x: number; y: number } | null>(null)
  const drawing = shelf.selectedId !== null

  function point(e: ReactPointerEvent<HTMLDivElement>) {
    const r = e.currentTarget.getBoundingClientRect()
    return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) }
  }

  function onDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (!drawing) return
    e.currentTarget.setPointerCapture(e.pointerId)
    start.current = point(e)
    shelf.setDraft(null)
  }

  function onMove(e: ReactPointerEvent<HTMLDivElement>) {
    const s = start.current
    if (!drawing || !s) return
    const p = point(e)
    shelf.setDraft({
      x: Math.min(s.x, p.x),
      y: Math.min(s.y, p.y),
      w: Math.abs(p.x - s.x),
      h: Math.abs(p.y - s.y),
    })
  }

  function onUp() {
    start.current = null
  }

  return (
    <div
      className={'slot-overlay' + (drawing ? ' drawing' : '')}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
    >
      {shelf.mine.map((it) =>
        it.slot && it.id !== shelf.selectedId ? (
          <SlotBox key={it.id} slot={it.slot} label={it.display_name} presence={presence[it.id]} />
        ) : null,
      )}
      {shelf.draft && <SlotBox slot={shelf.draft} label="新しい枠" draft />}
    </div>
  )
}

function SlotBox({
  slot,
  label,
  draft = false,
  presence,
}: {
  slot: Slot
  label: string
  draft?: boolean
  presence?: Presence
}) {
  // AI の判定があれば、名前の横に「ある 97%」などを出し、ないときは赤枠にする
  const state = !presence ? '' : presence.present === null ? ' unsure' : presence.present ? ' present' : ' absent'
  const text = presence ? `${label} ${presenceText(presence)}` : label
  return (
    <div
      className={'slot-box' + (draft ? ' draft' : '') + state}
      style={{
        left: `${slot.x * 100}%`,
        top: `${slot.y * 100}%`,
        width: `${slot.w * 100}%`,
        height: `${slot.h * 100}%`,
      }}
    >
      <span>{text}</span>
    </div>
  )
}

// 枠を描いているときに、映像のすぐ下に出す「保存／やめる」
export function SlotDrawBar({ shelf }: { shelf: ShelfState }) {
  if (!shelf.selectedId) return null
  const name = shelf.items.find((it) => it.id === shelf.selectedId)?.display_name ?? ''
  return (
    <div className="draw-bar">
      <p className="small">「{name}」を映像の上で指（マウス）でなぞって、四角で囲んでください。</p>
      {shelf.message && <p className="error small">{shelf.message}</p>}
      <div className="row">
        <button onClick={() => void shelf.save()} disabled={!shelf.draft}>
          この枠で保存
        </button>
        <button className="secondary" onClick={() => shelf.select(null)}>
          やめる
        </button>
      </div>
    </div>
  )
}

// 枠の一覧と操作ボタン
export function SlotPanel({
  shelf,
  deviceId,
  cameraOn,
  locked = false,
}: {
  shelf: ShelfState
  deviceId: string
  cameraOn: boolean
  locked?: boolean // 警備モード中は枠を動かさない（動かすと誤報になるため）
}) {
  return (
    <section className="card stack">
      <h2>
        <Icon name="frame" />
        棚の枠（定位置）
      </h2>
      <p className="muted small">
        {locked
          ? '警備モード中は枠を変更できません。'
          : cameraOn
            ? '備品を選んで「囲む」を押し、映像の上をなぞって四角で囲みます。'
            : '先に「監視スタート」でカメラを開いてください。'}
      </p>

      <table>
        <thead>
          <tr>
            <th>備品</th>
            <th>枠</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {shelf.items.map((it) => {
            const isMine = it.slot !== null && it.device_id === deviceId
            const isOther = it.slot !== null && it.device_id !== deviceId
            return (
              <tr key={it.id}>
                <td>{it.display_name}</td>
                <td>
                  <span className={'badge ' + (isMine ? 'present' : isOther ? 'borrowed' : 'offline')}>
                    {isMine ? '登録済み' : isOther ? '他の棚' : '未登録'}
                  </span>
                </td>
                <td className="actions">
                  <button
                    className="secondary"
                    onClick={() => {
                      shelf.select(it.id)
                      // 映像のところまで自動でスクロール
                      document.querySelector('.camera-wrap')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                    }}
                    disabled={!cameraOn || locked}
                  >
                    {isMine ? '囲み直す' : '囲む'}
                  </button>
                  {isMine && (
                    <button className="secondary" onClick={() => void shelf.clear(it.id)} disabled={locked}>
                      消す
                    </button>
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>

      {!shelf.selectedId && shelf.message && <p className="muted">{shelf.message}</p>}
    </section>
  )
}
