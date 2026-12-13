// ============================================================
// Edge Function: accounts
//   見張りスマホ（ペアリング）と Colab 用の学習アカウントを作る。
//   アカウントを作るには service role の鍵が必要なので、ブラウザではなくここで作る。
//   デプロイは CI が --no-verify-jwt で行う（ログイン前のスマホからも呼ぶため。
//   代わりに「管理者が出したコード」か「管理者のトークン」を必ず確かめる）
//   Secrets（任意）：DEVICE_EMAIL_DOMAIN … 端末アカウントのメールのドメイン（メールは送らない）
// ============================================================
import { createClient } from 'npm:@supabase/supabase-js@2'
import { CORS, handleAccounts } from './logic.ts'

const db = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
  auth: { persistSession: false, autoRefreshToken: false },
})

const must = <T>(r: { data: T; error: { message: string } | null }): T => {
  if (r.error) throw new Error(r.error.message)
  return r.data
}

Deno.serve(async (req) => {
  try {
    return await handleAccounts(req, {
      emailDomain: Deno.env.get('DEVICE_EMAIL_DOMAIN') ?? 'svg-device.invalid',
      rpc: async (fn, args) => must(await db.rpc(fn, args)),
      createUser: async (email, password, role) => {
        const data = must(await db.auth.admin.createUser({ email, password, email_confirm: true, app_metadata: { role } }))
        if (!data.user) throw new Error('アカウントを作れませんでした')
        return { id: data.user.id }
      },
      deleteUser: async (id) => {
        must(await db.auth.admin.deleteUser(id))
      },
      findUserByEmail: async (email) => {
        const data = must(await db.auth.admin.listUsers({ page: 1, perPage: 1000 }))
        const u = data.users.find((x) => x.email === email)
        return u ? { id: u.id } : null
      },
      updatePassword: async (id, password) => {
        must(await db.auth.admin.updateUserById(id, { password }))
      },
      roleFromToken: async (token) => {
        const { data, error } = await db.auth.getUser(token)
        if (error || !data.user) return null
        const role = (data.user.app_metadata as Record<string, unknown> | undefined)?.role
        return typeof role === 'string' ? role : null
      },
    })
  } catch (e) {
    console.error('accounts:', e instanceof Error ? e.message : String(e))
    return new Response(JSON.stringify({ error: 'サーバーでエラーが起きました。もう一度ためしてください' }), {
      status: 500,
      headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
    })
  }
})
