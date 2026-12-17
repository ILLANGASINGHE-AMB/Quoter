import { createClient } from '@supabase/supabase-js'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

export const isSupabaseConfigured = Boolean(
  supabaseUrl &&
    supabaseAnonKey &&
    !supabaseUrl.includes('placeholder-url.supabase.co') &&
    supabaseAnonKey !== 'placeholder-anon-key'
)

if (!isSupabaseConfigured) {
  console.warn(
    'Supabase credentials not found. Please set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in your .env file.'
  )
}

export const supabase = createClient(
  supabaseUrl || 'https://placeholder-url.supabase.co',
  supabaseAnonKey || 'placeholder-anon-key'
)

/**
 * Safely unsubscribes and force-removes a channel from supabase.getChannels()
 * even if the server leave acknowledgement times out or errors.
 */
export async function safeRemoveChannel(channel) {
  if (!channel) return
  try {
    await Promise.race([
      supabase.removeChannel(channel),
      new Promise((resolve) => setTimeout(resolve, 400)),
    ])
  } catch {
    // Ignore unsubscribe errors during teardown
  }
  try {
    channel.teardown()
  } catch {
    // Ignore teardown errors
  }
  if (supabase.getChannels().includes(channel)) {
    supabase.realtime._remove(channel)
  }
}

/**
 * Makes sure the Realtime websocket is open. Returns the final connection state
 * ('open' on success) so callers can show a precise error when wss:// is blocked.
 */
export async function waitForRealtimeConnection(timeoutMs = 10000) {
  if (supabase.realtime.isConnected()) return 'open'
  try {
    supabase.realtime.connect()
  } catch (err) {
    console.warn('[Realtime] connect() threw:', err)
  }
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (supabase.realtime.isConnected()) return 'open'
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  return supabase.realtime.connectionState()
}

/**
 * Ensures any stale/leaving/errored channel with the same topic is fully removed
 * before creating a fresh RealtimeChannel instance (prevents silent subscribe() no-ops).
 */
export async function createFreshChannel(topic, options) {
  const fullTopic = `realtime:${topic}`
  const existing = supabase.getChannels().filter((c) => c.topic === fullTopic)
  for (const ch of existing) {
    await safeRemoveChannel(ch)
  }
  return supabase.channel(topic, options)
}
