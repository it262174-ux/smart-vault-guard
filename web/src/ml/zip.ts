// ============================================================
// ZIP ファイルを作る（ライブラリなし・無圧縮）
//   JPEG はもともと圧縮されているので、無圧縮（store）で十分。
//   仕様：PKWARE APPNOTE の「local header → データ → central directory → end」
// ============================================================

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

// ZIP が中身の壊れチェックに使う CRC-32
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export type ZipEntry = { name: string; data: Uint8Array }

export function makeZip(entries: ZipEntry[], date: Date = new Date()): Uint8Array {
  if (entries.length > 0xffff) throw new Error('ファイルが多すぎます')
  const enc = new TextEncoder()
  // ZIP の日時は MS-DOS 形式
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1)
  const dosDate = ((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()

  const files = entries.map((e) => ({ name: enc.encode(e.name), data: e.data, crc: crc32(e.data) }))
  const localSize = files.reduce((n, f) => n + 30 + f.name.length + f.data.length, 0)
  const centralSize = files.reduce((n, f) => n + 46 + f.name.length, 0)
  if (localSize + centralSize > 0xffffffff) throw new Error('ZIP が大きすぎます（4GB まで）')

  const out = new Uint8Array(localSize + centralSize + 22)
  const view = new DataView(out.buffer)
  let p = 0
  const u16 = (v: number) => {
    view.setUint16(p, v, true)
    p += 2
  }
  const u32 = (v: number) => {
    view.setUint32(p, v >>> 0, true)
    p += 4
  }
  const bytes = (b: Uint8Array) => {
    out.set(b, p)
    p += b.length
  }

  // ① 各ファイル（local file header + 中身）
  const offsets: number[] = []
  for (const f of files) {
    offsets.push(p)
    u32(0x04034b50) // 目印
    u16(20) // 必要なバージョン 2.0
    u16(0x0800) // ファイル名は UTF-8
    u16(0) // 無圧縮
    u16(dosTime)
    u16(dosDate)
    u32(f.crc)
    u32(f.data.length) // 圧縮後サイズ
    u32(f.data.length) // 元のサイズ
    u16(f.name.length)
    u16(0) // extra なし
    bytes(f.name)
    bytes(f.data)
  }

  // ② 目次（central directory）
  const centralStart = p
  files.forEach((f, i) => {
    u32(0x02014b50)
    u16(20) // 作成バージョン
    u16(20) // 必要なバージョン
    u16(0x0800)
    u16(0)
    u16(dosTime)
    u16(dosDate)
    u32(f.crc)
    u32(f.data.length)
    u32(f.data.length)
    u16(f.name.length)
    u16(0) // extra
    u16(0) // コメント
    u16(0) // ディスク番号
    u16(0) // 内部属性
    u32(0) // 外部属性
    u32(offsets[i]!)
    bytes(f.name)
  })

  // ③ 終わりの印
  const centralBytes = p - centralStart
  u32(0x06054b50)
  u16(0)
  u16(0)
  u16(files.length)
  u16(files.length)
  u32(centralBytes) // 目次のサイズ
  u32(centralStart) // 目次の位置
  u16(0) // コメントなし
  return out
}
