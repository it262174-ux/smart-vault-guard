import { createClient } from '@supabase/supabase-js'

// web/.env.local に書いた値を読む（.env.local は Git に入らない）
const url = import.meta.env.VITE_SUPABASE_URL as string | undefined
const key = import.meta.env.VITE_SUPABASE_KEY as string | undefined

export const configError =
  !url || !key
    ? 'web/.env.local に VITE_SUPABASE_URL と VITE_SUPABASE_KEY を設定してください（npx supabase status で確認できます）'
    : null

export const supabase = createClient(url ?? 'http://127.0.0.1:54321', key ?? 'missing-key')

// ログインアカウントの役割は app_metadata.role（本人は変更できない）
//   admin（管理者）・teacher（先生：見るだけ）・device（見張りスマホ）・trainer（Colab 用。画面は使わない）
export type AppRole = 'admin' | 'teacher' | 'device' | 'trainer' | ''

export function roleOf(appMetadata: Record<string, unknown> | undefined): AppRole {
  const r = appMetadata?.role
  return r === 'admin' || r === 'teacher' || r === 'device' || r === 'trainer' ? r : ''
}
