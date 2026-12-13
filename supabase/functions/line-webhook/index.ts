// ============================================================
// Edge Function: line-webhook
//   LINE Developers の「Webhook URL」に
//     https://<プロジェクト>.supabase.co/functions/v1/line-webhook
//   を入れる。デプロイは CI が --no-verify-jwt で行う（LINE は Supabase のトークンを持たないため。
//   代わりに LINE の署名を必ず確かめる）
//   Secrets（ダッシュボード → Edge Functions → Secrets）：LINE_CHANNEL_SECRET
// ============================================================
import { createClient } from 'npm:@supabase/supabase-js@2'
import { handleLineWebhook } from './logic.ts'

const secret = Deno.env.get('LINE_CHANNEL_SECRET') ?? ''
const db = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
  auth: { persistSession: false, autoRefreshToken: false },
})

if (!secret) console.error('LINE_CHANNEL_SECRET が設定されていません（すべてのリクエストを断ります）')

Deno.serve((req) =>
  handleLineWebhook(req, {
    secret,
    rpc: async (fn, args) => {
      const { data, error } = await db.rpc(fn, args)
      if (error) throw new Error(error.message)
      return data
    },
  }),
)
