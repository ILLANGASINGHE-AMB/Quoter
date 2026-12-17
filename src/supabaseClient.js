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

const resolvedUrl = supabaseUrl || 'https://placeholder-url.supabase.co'
const resolvedKey = supabaseAnonKey || 'placeholder-anon-key'

export const supabase = createClient(resolvedUrl, resolvedKey)

// Dedicated client for voice matchmaking/signaling/relay so voice Realtime channels
// use their own WebSocket connection and are never throttled by feed subscriptions.
export const voiceSupabase = createClient(resolvedUrl, resolvedKey, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
})

async function removeChannelFromClient(client, channel) {
  if (!channel) return
  try {
    await Promise.race([
      client.removeChannel(channel),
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
  if (client.getChannels().includes(channel)) {
    client.realtime._remove(channel)
  }
}

async function freshChannelOnClient(client, topic, options) {
  const fullTopic = `realtime:${topic}`
  const existing = client.getChannels().filter((c) => c.topic === fullTopic)
  for (const ch of existing) {
    await removeChannelFromClient(client, ch)
  }
  return client.channel(topic, options)
}

export async function safeRemoveChannel(channel) {
  return removeChannelFromClient(supabase, channel)
}

export async function createFreshChannel(topic, options) {
  return freshChannelOnClient(supabase, topic, options)
}

export async function safeRemoveVoiceChannel(channel) {
  return removeChannelFromClient(voiceSupabase, channel)
}

export async function createFreshVoiceChannel(topic, options) {
  return freshChannelOnClient(voiceSupabase, topic, options)
}

export async function waitForRealtimeConnection(timeoutMs = 10000, client = voiceSupabase) {
  if (client.realtime.isConnected()) return 'open'
  try {
    client.realtime.connect()
  } catch (err) {
    console.warn('[Realtime] connect() threw:', err)
  }
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (client.realtime.isConnected()) return 'open'
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  return client.realtime.connectionState()
}
