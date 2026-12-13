// ============================================================
// アカウントを作る処理の中身（Deno に依存しない部分）
//   { action: 'pair', code }   … 見張りスマホにする。管理者が出した 6 桁のコードが必要
//   { action: 'trainer' }      … Colab 用の学習アカウントを作る（作り直す）。管理者のトークンが必要
// パスワードは毎回ランダムに作り、1 回だけ返す（DB には Supabase Auth がハッシュで保存）
// ============================================================

export type Deps = {
  rpc: (fn: string, args: Record<string, unknown>) => Promise<unknown>
  createUser: (email: string, password: string, role: 'device' | 'trainer') => Promise<{ id: string }>
  deleteUser: (id: string) => Promise<void>
  findUserByEmail: (email: string) => Promise<{ id: string } | null>
  updatePassword: (id: string, password: string) => Promise<void>
  roleFromToken: (token: string) => Promise<string | null>
  emailDomain: string
}

export const CORS = {
  'Access-Control-Allow-Origin': '*', // コードか管理者のトークンがないと何もできないので、どのサイトからでもよい
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' } })

export function randomSecret(bytes = 24): string {
  const a = crypto.getRandomValues(new Uint8Array(bytes))
  let bin = ''
  for (const b of a) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const randomHex = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('')

export async function handleAccounts(req: Request, deps: Deps): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return json({ error: 'POST だけ使えます' }, 405)

  let body: { action?: unknown; code?: unknown }
  try {
    body = (await req.json()) as typeof body
  } catch {
    return json({ error: 'JSON ではありません' }, 400)
  }

  // ---------- 見張りスマホにする ----------
  if (body.action === 'pair') {
    const code = typeof body.code === 'string' ? body.code.normalize('NFKC').replace(/\s/g, '') : ''
    if (!/^[0-9]{6}$/.test(code)) return json({ error: 'コードは 6 桁の数字です' }, 400)
    const claim = (await deps.rpc('pair_claim', { p_code: code })) as { ok?: boolean; error?: string; name?: string }
    if (!claim?.ok || !claim.name) {
      return json({ error: claim?.error === 'expired' ? 'コードの期限が切れました。管理画面で新しいコードを出してください' : 'コードが違います' }, 400)
    }
    const email = `shelf-${randomHex(6)}@${deps.emailDomain}`
    const password = randomSecret()
    const user = await deps.createUser(email, password, 'device')
    try {
      await deps.rpc('pair_register_device', { p_user_id: user.id, p_name: claim.name })
    } catch (e) {
      await deps.deleteUser(user.id) // 端末の登録に失敗したら、作ったアカウントも消す
      throw e
    }
    return json({ email, password, name: claim.name })
  }

  // ---------- Colab 用の学習アカウント ----------
  if (body.action === 'trainer') {
    const token = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '')
    const role = token ? await deps.roleFromToken(token) : null
    if (role !== 'admin') return json({ error: '管理者だけが使えます' }, 403)
    const email = `trainer@${deps.emailDomain}`
    const password = randomSecret()
    const found = await deps.findUserByEmail(email)
    if (found) await deps.updatePassword(found.id, password) // 作り直すと、前のパスワードは使えなくなる
    else await deps.createUser(email, password, 'trainer')
    return json({ email, password })
  }

  return json({ error: 'action が正しくありません' }, 400)
}
