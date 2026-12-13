// ============================================================
// LINE の Webhook の中身（Deno に依存しない部分。テストしやすいように分けている）
//   1. 署名（X-Line-Signature）を確かめる → LINE から来たものだけ受ける
//   2. 6 桁の数字が届いたら「連携」、ブロックされたら「連携を外す」
//   返信は DB から送る（このファイルはアクセストークンを持たない）
// ============================================================

export type Rpc = (fn: string, args: Record<string, unknown>) => Promise<unknown>

type LineEvent = {
  type?: string
  source?: { type?: string; userId?: string }
  message?: { type?: string; text?: string }
}

const enc = new TextEncoder()

// HMAC-SHA256（チャネルシークレット）を base64 にしたものが、ヘッダーの値と同じか
export async function verifySignature(secret: string, body: string, signature: string | null): Promise<boolean> {
  if (!secret || !signature) return false
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(body)))
  let bin = ''
  for (const b of mac) bin += String.fromCharCode(b)
  const expected = btoa(bin)
  if (expected.length !== signature.length) return false
  // 1 文字ずつ比べて、違う場所で早く終わらない（時間の差から推測されないように）
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i)
  return diff === 0
}

// 「１２３ ４５６」のような全角・空白入りも 6 桁の数字にする
export function toCode(text: string): string | null {
  const s = text.normalize('NFKC').replace(/[\s-]/g, '')
  return /^[0-9]{6}$/.test(s) ? s : null
}

export async function handleLineWebhook(req: Request, deps: { secret: string; rpc: Rpc }): Promise<Response> {
  if (req.method !== 'POST') return new Response('method not allowed', { status: 405 })
  const body = await req.text()
  if (body.length > 100_000) return new Response('too large', { status: 413 })
  if (!(await verifySignature(deps.secret, body, req.headers.get('x-line-signature')))) {
    return new Response('bad signature', { status: 401 })
  }

  let events: LineEvent[] = []
  try {
    const parsed = JSON.parse(body) as { events?: unknown }
    if (Array.isArray(parsed.events)) events = parsed.events as LineEvent[]
  } catch {
    return new Response('bad json', { status: 400 })
  }

  for (const ev of events.slice(0, 20)) {
    // 1 対 1 のトークだけ（グループは使わない）
    const uid = ev.source?.type === 'user' ? ev.source.userId : undefined
    if (!uid || !/^U[0-9a-f]{32}$/.test(uid)) continue
    try {
      if (ev.type === 'unfollow') {
        await deps.rpc('line_unlink', { p_line_user_id: uid })
      } else if (ev.type === 'message' && ev.message?.type === 'text') {
        const code = toCode(ev.message.text ?? '')
        if (code) await deps.rpc('line_link_with_code', { p_line_user_id: uid, p_code: code })
      }
      // follow（友だち追加）は何もしない。あいさつは LINE Official Account Manager の「あいさつメッセージ」で出す（無料）
    } catch (e) {
      console.error('DB の呼び出しに失敗:', e instanceof Error ? e.message : String(e))
    }
  }
  // LINE には 200 を返す（エラーで返すと、LINE が何度も送り直してくる）
  return new Response('ok')
}
