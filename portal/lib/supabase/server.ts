import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'

export async function createClient() {
  const cookieStore = await cookies()
  const supabaseUrl =
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    "https://sclvmvpjklxdzvfgxbca.supabase.co";
  const supabaseAnonKey =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InNjbHZtdnBqa2x4ZHp2Zmd4YmNhIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTgwNDM0NDIsImV4cCI6MjExMzYxOTQ0Mn0.XT6GjBWTaklB4TYv3UKEl_OQoOy6KJxo55O4ffTpcyI";

  return createServerClient(
    supabaseUrl,
    supabaseAnonKey,
    {
      cookies: {
        getAll() { return cookieStore.getAll() },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            )
          } catch {
            // Handled when called from Server Component context
          }
        },
      },
    }
  )
}
