import {
  createFreshVoiceChannel,
  isSupabaseConfigured,
  safeRemoveVoiceChannel,
} from './supabaseClient';

// Unique per-tab identifier so a tab's own waiting state does not light up its own "JOIN CALL" badge.
const tabClientId =
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : Math.random().toString(36).substring(2, 15);

const listeners = new Set();
let channel = null;
let channelReady = false;
let connectingPromise = null;
let localWaiting = false;
let broadcastWaitingTimer = null;
let hasPresenceWaiters = false;
let hasBroadcastWaiter = false;
let reconnectTimer = null;

function notifyListeners() {
  const isWaiting = hasPresenceWaiters || hasBroadcastWaiter;
  listeners.forEach((cb) => {
    try {
      cb(isWaiting);
    } catch (err) {
      console.warn('[VoiceStatus] listener error:', err);
    }
  });
}

function evaluatePresence(ch) {
  if (!ch) return;
  const state = ch.presenceState() || {};
  const otherWaiters = Object.keys(state).filter((key) => {
    if (key === tabClientId) return false;
    const entries = state[key];
    return Array.isArray(entries) && entries.some((e) => e && e.waiting);
  });
  hasPresenceWaiters = otherWaiters.length > 0;
  notifyListeners();
}

function scheduleReconnect() {
  if (reconnectTimer || listeners.size === 0 || !isSupabaseConfigured) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    ensureVoiceStatusChannel();
  }, 3000);
}

export async function ensureVoiceStatusChannel() {
  if (!isSupabaseConfigured) return null;
  if (channel && channelReady) return channel;
  if (connectingPromise) return connectingPromise;

  connectingPromise = (async () => {
    try {
      if (channel) {
        await safeRemoveVoiceChannel(channel);
        channel = null;
        channelReady = false;
      }

      const ch = await createFreshVoiceChannel('voice-status', {
        config: {
          presence: { key: tabClientId },
          broadcast: { self: false },
        },
      });
      channel = ch;

      ch.on('presence', { event: 'sync' }, () => evaluatePresence(ch))
        .on('presence', { event: 'join' }, () => evaluatePresence(ch))
        .on('presence', { event: 'leave' }, () => evaluatePresence(ch))
        .on('broadcast', { event: 'ping' }, ({ payload }) => {
          if (payload && payload.sender === tabClientId) return;
          if (payload && payload.waiting === false) {
            hasBroadcastWaiter = false;
            if (broadcastWaitingTimer) {
              clearTimeout(broadcastWaitingTimer);
              broadcastWaitingTimer = null;
            }
            notifyListeners();
            return;
          }
          hasBroadcastWaiter = true;
          notifyListeners();
          if (broadcastWaitingTimer) clearTimeout(broadcastWaitingTimer);
          broadcastWaitingTimer = setTimeout(() => {
            hasBroadcastWaiter = false;
            notifyListeners();
          }, 4500);
        })
        .subscribe(async (status) => {
          if (status === 'SUBSCRIBED') {
            channelReady = true;
            if (localWaiting) {
              try {
                await ch.track({ waiting: true, clientId: tabClientId, ts: Date.now() });
              } catch {
                // Ignore transient track errors
              }
            }
            evaluatePresence(ch);
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
            if (channel === ch) {
              channelReady = false;
              channel = null;
              scheduleReconnect();
            }
          }
        });

      return ch;
    } finally {
      connectingPromise = null;
    }
  })();

  return connectingPromise;
}

export function onVoiceWaiting(cb) {
  listeners.add(cb);
  ensureVoiceStatusChannel();
  // Immediately emit current known state
  cb(hasPresenceWaiters || hasBroadcastWaiter);
  return () => {
    listeners.delete(cb);
  };
}

export async function setVoiceWaitingState(isWaiting) {
  localWaiting = Boolean(isWaiting);
  if (!isSupabaseConfigured) return;

  const ch = await ensureVoiceStatusChannel();
  if (!ch || !channelReady) return;

  try {
    if (localWaiting) {
      await ch.track({ waiting: true, clientId: tabClientId, ts: Date.now() });
      ch.send({
        type: 'broadcast',
        event: 'ping',
        payload: { sender: tabClientId, waiting: true },
      });
    } else {
      await ch.untrack();
      ch.send({
        type: 'broadcast',
        event: 'ping',
        payload: { sender: tabClientId, waiting: false },
      });
    }
  } catch (err) {
    console.warn('[VoiceStatus] failed to update waiting state:', err);
  }
}

export function sendVoiceWaitingPing() {
  if (!isSupabaseConfigured || !channel || !channelReady) return;
  channel.send({
    type: 'broadcast',
    event: 'ping',
    payload: { sender: tabClientId, waiting: true },
  });
}
