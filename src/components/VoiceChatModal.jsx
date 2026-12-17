import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Phone,
  PhoneOff,
  Mic,
  MicOff,
  Loader2,
  PhoneForwarded,
  RefreshCw,
  AlertCircle,
  SkipForward,
} from 'lucide-react';
import {
  voiceSupabase,
  createFreshVoiceChannel,
  isSupabaseConfigured,
  safeRemoveVoiceChannel,
  waitForRealtimeConnection,
} from '../supabaseClient';
import { sendVoiceWaitingPing, setVoiceWaitingState } from '../voiceStatus';
import { startRealtimeAudioRelay } from '../utils/voiceRelay';

const generatePeerId = () =>
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
    : Math.random().toString(36).substring(2, 12) + Date.now().toString(36).slice(-4);

function buildIceServers() {
  const servers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];

  const turnUrl = import.meta.env.VITE_TURN_URL;
  const turnUsername = import.meta.env.VITE_TURN_USERNAME;
  const turnCredential = import.meta.env.VITE_TURN_CREDENTIAL;
  if (turnUrl) {
    const urls = turnUrl.includes(',')
      ? turnUrl.split(',').map((u) => u.trim()).filter(Boolean)
      : turnUrl.trim();
    const entry = { urls };
    if (turnUsername) entry.username = turnUsername;
    if (turnCredential) entry.credential = turnCredential;
    servers.push(entry);
  }

  return servers;
}

function formatDuration(totalSeconds) {
  const mins = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
  const secs = String(totalSeconds % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

export default function VoiceChatModal({ isOpen, onClose, isCallWaiting = false }) {
  // idle | requesting_mic | connecting_lobby | searching | connecting | connected | ended | error
  const [status, setStatus] = useState('idle');
  const [isMuted, setIsMuted] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [endedNotice, setEndedNotice] = useState('');
  const [callSeconds, setCallSeconds] = useState(0);
  const [transportMode, setTransportMode] = useState('webrtc'); // webrtc | relay

  // Synchronous refs so Realtime callbacks never read stale React closures
  const sessionTokenRef = useRef(0);
  const phaseRef = useRef('idle');
  const peerIdRef = useRef(null);
  const partnerIdRef = useRef(null);
  const callIdRef = useRef(null);
  const isMutedRef = useRef(false);

  const localStreamRef = useRef(null);
  const peerConnectionRef = useRef(null);
  const relayControllerRef = useRef(null);
  const relayActiveRef = useRef(false);
  const audioRef = useRef(null);
  const channelRef = useRef(null);

  const pingIntervalRef = useRef(null);
  const lobbyTimeoutRef = useRef(null);
  const proposeTimeoutRef = useRef(null);
  const webrtcFallbackTimeoutRef = useRef(null);
  const connectWatchdogRef = useRef(null);
  const iceDisconnectGraceRef = useRef(null);

  const pendingCandidatesRef = useRef([]);
  const ignoredPeersRef = useRef(new Map()); // peerId -> expiry timestamp
  const lastTargetedPingRef = useRef(new Map());

  const clearTimers = useCallback(() => {
    if (pingIntervalRef.current) {
      clearInterval(pingIntervalRef.current);
      pingIntervalRef.current = null;
    }
    if (lobbyTimeoutRef.current) {
      clearTimeout(lobbyTimeoutRef.current);
      lobbyTimeoutRef.current = null;
    }
    if (proposeTimeoutRef.current) {
      clearTimeout(proposeTimeoutRef.current);
      proposeTimeoutRef.current = null;
    }
    if (webrtcFallbackTimeoutRef.current) {
      clearTimeout(webrtcFallbackTimeoutRef.current);
      webrtcFallbackTimeoutRef.current = null;
    }
    if (connectWatchdogRef.current) {
      clearTimeout(connectWatchdogRef.current);
      connectWatchdogRef.current = null;
    }
    if (iceDisconnectGraceRef.current) {
      clearTimeout(iceDisconnectGraceRef.current);
      iceDisconnectGraceRef.current = null;
    }
  }, []);

  const closePeerConnection = useCallback(() => {
    const pc = peerConnectionRef.current;
    peerConnectionRef.current = null;
    if (pc) {
      pc.ontrack = null;
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        // Ignore close errors
      }
    }
  }, []);

  const stopRelay = useCallback(async () => {
    relayActiveRef.current = false;
    const ctrl = relayControllerRef.current;
    relayControllerRef.current = null;
    if (ctrl) {
      try {
        await ctrl.stop();
      } catch {
        // Ignore stop errors
      }
    }
  }, []);

  const cleanupResources = useCallback(
    async ({ notifyPartner = true, stopMic = true } = {}) => {
      sessionTokenRef.current += 1;
      clearTimers();
      setVoiceWaitingState(false);

      const ch = channelRef.current;
      const partner = partnerIdRef.current;
      const myId = peerIdRef.current;
      const activeCallId = callIdRef.current;

      if (notifyPartner && ch && partner && myId) {
        try {
          ch.send({
            type: 'broadcast',
            event: 'webrtc-signal',
            payload: {
              target: partner,
              sender: myId,
              callId: activeCallId,
              signal: { type: 'hangup', callId: activeCallId },
            },
          });
        } catch {
          // Ignore send errors on teardown
        }
      }

      channelRef.current = null;
      partnerIdRef.current = null;
      callIdRef.current = null;
      pendingCandidatesRef.current = [];
      ignoredPeersRef.current.clear();
      lastTargetedPingRef.current.clear();

      closePeerConnection();
      await stopRelay();

      if (audioRef.current) {
        try {
          audioRef.current.pause();
        } catch {
          // Ignore pause errors
        }
        audioRef.current.srcObject = null;
      }

      if (stopMic && localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((track) => track.stop());
        localStreamRef.current = null;
      }

      if (ch) {
        await safeRemoveVoiceChannel(ch);
      }
    },
    [clearTimers, closePeerConnection, stopRelay]
  );

  const handleHangup = useCallback(async () => {
    phaseRef.current = 'idle';
    setStatus('idle');
    setIsMuted(false);
    isMutedRef.current = false;
    setErrorMessage('');
    setEndedNotice('');
    setCallSeconds(0);
    setTransportMode('webrtc');
    await cleanupResources({ notifyPartner: true, stopMic: true });
  }, [cleanupResources]);

  const handleClose = useCallback(async () => {
    await handleHangup();
    onClose();
  }, [handleHangup, onClose]);

  // Call duration timer while connected
  useEffect(() => {
    if (status !== 'connected') {
      setCallSeconds(0);
      return undefined;
    }
    const timer = setInterval(() => {
      setCallSeconds((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [status]);

  // Cleanup if modal closes externally or unmounts
  useEffect(() => {
    if (!isOpen && phaseRef.current !== 'idle') {
      phaseRef.current = 'idle';
      setStatus('idle');
      cleanupResources({ notifyPartner: true, stopMic: true });
    }
  }, [isOpen, cleanupResources]);

  useEffect(() => {
    return () => {
      cleanupResources({ notifyPartner: true, stopMic: true });
    };
  }, [cleanupResources]);

  const toggleMute = () => {
    if (!localStreamRef.current) return;
    const tracks = localStreamRef.current.getAudioTracks();
    if (tracks.length === 0) return;
    const nextEnabled = !tracks[0].enabled;
    tracks.forEach((track) => {
      track.enabled = nextEnabled;
    });
    const muted = !nextEnabled;
    isMutedRef.current = muted;
    setIsMuted(muted);
  };

  // Unlock <audio> element during the user's click gesture for iOS Safari / Mobile browsers
  const unlockAudioElement = () => {
    const el = audioRef.current;
    if (!el) return;
    el.muted = false;
    el.volume = 1;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        const dest = ctx.createMediaStreamDestination();
        el.srcObject = dest.stream;
        el.play()
          .catch(() => {})
          .finally(() => {
            if (el.srcObject === dest.stream) {
              el.srcObject = null;
            }
            ctx.close().catch(() => {});
          });
      }
    } catch {
      // Best-effort unlock
    }
  };

  const markConnected = useCallback(
    (mode, token) => {
      if (sessionTokenRef.current !== token) return;
      if (webrtcFallbackTimeoutRef.current && mode === 'webrtc') {
        clearTimeout(webrtcFallbackTimeoutRef.current);
        webrtcFallbackTimeoutRef.current = null;
      }
      if (connectWatchdogRef.current) {
        clearTimeout(connectWatchdogRef.current);
        connectWatchdogRef.current = null;
      }
      setTransportMode(mode);
      if (phaseRef.current !== 'connected') {
        phaseRef.current = 'connected';
        setStatus('connected');
      }
    },
    []
  );

  const activateRelayFallback = useCallback(
    async (activeCallId, targetPeerId, token, notifyPeer = false) => {
      if (sessionTokenRef.current !== token) return;
      if (relayActiveRef.current) return;
      if (phaseRef.current !== 'connecting' && phaseRef.current !== 'connected') return;

      relayActiveRef.current = true;
      console.log('[Voice] Switching to Realtime Audio Relay fallback for call:', activeCallId);

      if (webrtcFallbackTimeoutRef.current) {
        clearTimeout(webrtcFallbackTimeoutRef.current);
        webrtcFallbackTimeoutRef.current = null;
      }
      if (iceDisconnectGraceRef.current) {
        clearTimeout(iceDisconnectGraceRef.current);
        iceDisconnectGraceRef.current = null;
      }

      if (notifyPeer && channelRef.current && peerIdRef.current) {
        try {
          channelRef.current.send({
            type: 'broadcast',
            event: 'webrtc-signal',
            payload: {
              target: targetPeerId,
              sender: peerIdRef.current,
              callId: activeCallId,
              signal: { type: 'switch-relay', callId: activeCallId },
            },
          });
        } catch {
          // Ignore broadcast error
        }
      }

      // Close direct RTCPeerConnection cleanly before relay audio starts
      closePeerConnection();
      if (audioRef.current) {
        audioRef.current.srcObject = null;
      }

      try {
        const ctrl = await startRealtimeAudioRelay({
          callId: activeCallId,
          peerId: peerIdRef.current,
          localStream: localStreamRef.current,
          isMutedRef,
          onConnected: () => {
            markConnected('relay', token);
          },
          onError: (err) => {
            if (sessionTokenRef.current !== token) return;
            console.error('[Voice] Relay fallback error:', err);
            phaseRef.current = 'error';
            setErrorMessage(
              'හඬ සම්බන්ධතාවය පිහිටුවීමට නොහැකි විය. කරුණාකර නැවත උත්සාහ කරන්න. (Could not establish audio stream. Please retry.)'
            );
            setStatus('error');
            cleanupResources({ notifyPartner: true, stopMic: true });
          },
        });

        if (sessionTokenRef.current !== token) {
          await ctrl.stop();
          return;
        }
        relayControllerRef.current = ctrl;
      } catch (err) {
        if (sessionTokenRef.current !== token) return;
        console.error('[Voice] Failed to initialize audio relay:', err);
        phaseRef.current = 'error';
        setErrorMessage(
          'හඬ සම්බන්ධතාවය පිහිටුවීමට නොහැකි විය. කරුණාකර නැවත උත්සාහ කරන්න. (Audio relay failed. Please retry.)'
        );
        setStatus('error');
        cleanupResources({ notifyPartner: true, stopMic: true });
      }
    },
    [cleanupResources, closePeerConnection, markConnected]
  );

  const initializeWebRTC = useCallback(
    async (isInitiator, targetPeerId, activeCallId, token) => {
      if (sessionTokenRef.current !== token) return null;
      closePeerConnection();
      pendingCandidatesRef.current = [];

      console.log(
        '[Voice] Initializing WebRTC, isInitiator:',
        isInitiator,
        'target:',
        targetPeerId
      );

      const pc = new RTCPeerConnection({
        iceServers: buildIceServers(),
        iceCandidatePoolSize: 4,
      });
      peerConnectionRef.current = pc;

      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((track) => {
          pc.addTrack(track, localStreamRef.current);
        });
      }

      pc.ontrack = (event) => {
        if (sessionTokenRef.current !== token || relayActiveRef.current) return;
        console.log('[Voice] Remote WebRTC track received');
        if (audioRef.current) {
          if (event.streams && event.streams[0]) {
            audioRef.current.srcObject = event.streams[0];
          } else {
            const inbound = new MediaStream();
            inbound.addTrack(event.track);
            audioRef.current.srcObject = inbound;
          }
          audioRef.current.play().catch((e) => {
            console.warn('[Voice] autoPlay audio warning:', e);
          });
        }
      };

      pc.onicecandidate = (event) => {
        if (
          sessionTokenRef.current !== token ||
          relayActiveRef.current ||
          !event.candidate ||
          !channelRef.current
        ) {
          return;
        }
        const candidateJson =
          typeof event.candidate.toJSON === 'function'
            ? event.candidate.toJSON()
            : {
                candidate: event.candidate.candidate,
                sdpMid: event.candidate.sdpMid,
                sdpMLineIndex: event.candidate.sdpMLineIndex,
              };

        channelRef.current.send({
          type: 'broadcast',
          event: 'webrtc-signal',
          payload: {
            target: targetPeerId,
            sender: peerIdRef.current,
            callId: activeCallId,
            signal: { type: 'candidate', callId: activeCallId, candidate: candidateJson },
          },
        });
      };

      const handleIceConnected = () => {
        if (sessionTokenRef.current !== token || relayActiveRef.current) return;
        if (iceDisconnectGraceRef.current) {
          clearTimeout(iceDisconnectGraceRef.current);
          iceDisconnectGraceRef.current = null;
        }
        markConnected('webrtc', token);
        if (audioRef.current && audioRef.current.paused && audioRef.current.srcObject) {
          audioRef.current.play().catch(() => {});
        }
      };

      const handleIceFailed = () => {
        if (sessionTokenRef.current !== token || relayActiveRef.current) return;
        console.warn('[Voice] Direct WebRTC P2P failed; falling back to Realtime Audio Relay');
        activateRelayFallback(activeCallId, targetPeerId, token, true);
      };

      pc.onconnectionstatechange = () => {
        if (sessionTokenRef.current !== token || relayActiveRef.current) return;
        console.log('[Voice] WebRTC connectionState:', pc.connectionState);
        if (pc.connectionState === 'connected') {
          handleIceConnected();
        } else if (pc.connectionState === 'failed') {
          handleIceFailed();
        }
      };

      pc.oniceconnectionstatechange = () => {
        if (sessionTokenRef.current !== token || relayActiveRef.current) return;
        console.log('[Voice] WebRTC iceConnectionState:', pc.iceConnectionState);
        if (
          pc.iceConnectionState === 'connected' ||
          pc.iceConnectionState === 'completed'
        ) {
          handleIceConnected();
        } else if (pc.iceConnectionState === 'disconnected') {
          if (!iceDisconnectGraceRef.current) {
            iceDisconnectGraceRef.current = setTimeout(() => {
              iceDisconnectGraceRef.current = null;
              if (
                sessionTokenRef.current === token &&
                !relayActiveRef.current &&
                peerConnectionRef.current === pc &&
                (pc.iceConnectionState === 'disconnected' ||
                  pc.iceConnectionState === 'failed')
              ) {
                handleIceFailed();
              }
            }, 4500);
          }
        } else if (pc.iceConnectionState === 'failed') {
          handleIceFailed();
        }
      };

      if (isInitiator) {
        const offer = await pc.createOffer({ offerToReceiveAudio: true });
        if (sessionTokenRef.current !== token) return pc;
        await pc.setLocalDescription(offer);
        if (sessionTokenRef.current !== token || !channelRef.current) return pc;

        channelRef.current.send({
          type: 'broadcast',
          event: 'webrtc-signal',
          payload: {
            target: targetPeerId,
            sender: peerIdRef.current,
            callId: activeCallId,
            signal: {
              type: 'offer',
              callId: activeCallId,
              sdpType: offer.type,
              sdp: offer.sdp,
            },
          },
        });
      }

      return pc;
    },
    [activateRelayFallback, closePeerConnection, markConnected]
  );

  const startSearch = useCallback(async () => {
    unlockAudioElement();
    setErrorMessage('');
    setEndedNotice('');
    setIsMuted(false);
    isMutedRef.current = false;
    setCallSeconds(0);
    setTransportMode('webrtc');

    if (!isSupabaseConfigured) {
      phaseRef.current = 'error';
      setStatus('error');
      setErrorMessage(
        'සේවාදායක සැකසුම් හමු නොවීය (Supabase env vars VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY missing).'
      );
      return;
    }

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      phaseRef.current = 'error';
      setStatus('error');
      setErrorMessage(
        'මෙම බ්‍රව්සරයේ මයික්‍රෆෝන පහසුකම ක්‍රියාත්මක කළ නොහැක. HTTPS හරහා විවෘත කරන්න. (Microphone requires HTTPS.)'
      );
      return;
    }

    // Keep existing active mic stream when skipping to next caller if still live
    const existingStream = localStreamRef.current;
    const hasLiveMic =
      existingStream &&
      existingStream.getAudioTracks().some((t) => t.readyState === 'live');
    if (hasLiveMic) {
      existingStream.getAudioTracks().forEach((t) => {
        t.enabled = true;
      });
    }

    await cleanupResources({ notifyPartner: true, stopMic: !hasLiveMic });

    const myToken = sessionTokenRef.current;
    const myPeerId = generatePeerId();
    peerIdRef.current = myPeerId;

    try {
      if (!hasLiveMic) {
        phaseRef.current = 'requesting_mic';
        setStatus('requesting_mic');
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        if (sessionTokenRef.current !== myToken) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        localStreamRef.current = stream;
      }

      phaseRef.current = 'connecting_lobby';
      setStatus('connecting_lobby');

      // Make sure the websocket itself is open before joining; gives a precise error if blocked
      const socketState = await waitForRealtimeConnection(12000);
      if (sessionTokenRef.current !== myToken) return;
      if (socketState !== 'open') {
        console.error('[Voice] Realtime websocket not open, state:', socketState);
        phaseRef.current = 'error';
        setErrorMessage(
          `Realtime websocket (wss://*.supabase.co) එක විවෘත කළ නොහැකි විය [${socketState}]. VPN / Brave Shields / Ad-blocker / network firewall අක්‍රිය කර නැවත උත්සාහ කරන්න. (Realtime websocket blocked.)`
        );
        setStatus('error');
        cleanupResources({ notifyPartner: false, stopMic: true });
        return;
      }

      const channel = await createFreshVoiceChannel('voice-matchmaking', {
        config: {
          presence: { key: myPeerId },
          broadcast: { self: false },
        },
      });

      if (sessionTokenRef.current !== myToken) {
        await safeRemoveVoiceChannel(channel);
        return;
      }
      channelRef.current = channel;

      const flushCandidates = async (pc) => {
        const queued = pendingCandidatesRef.current;
        pendingCandidatesRef.current = [];
        for (const c of queued) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(c));
          } catch (e) {
            console.warn('[Voice] addIceCandidate failed:', e);
          }
        }
      };

      const isPeerIgnored = (otherId) => {
        const exp = ignoredPeersRef.current.get(otherId);
        if (!exp) return false;
        if (Date.now() > exp) {
          ignoredPeersRef.current.delete(otherId);
          return false;
        }
        return true;
      };

      const beginConnectingTimers = (activeCallId, partnerId, isInitiator) => {
        if (webrtcFallbackTimeoutRef.current) clearTimeout(webrtcFallbackTimeoutRef.current);
        // If direct WebRTC ICE hasn't connected within 6s (Brave Shields / CGNAT / no NAT loopback),
        // seamlessly switch to Realtime Audio Relay so the call always connects.
        const fallbackDelayMs = isInitiator ? 6000 : 7500;
        webrtcFallbackTimeoutRef.current = setTimeout(() => {
          webrtcFallbackTimeoutRef.current = null;
          if (
            sessionTokenRef.current === myToken &&
            phaseRef.current === 'connecting' &&
            !relayActiveRef.current
          ) {
            activateRelayFallback(activeCallId, partnerId, myToken, true);
          }
        }, fallbackDelayMs);

        if (connectWatchdogRef.current) clearTimeout(connectWatchdogRef.current);
        connectWatchdogRef.current = setTimeout(() => {
          connectWatchdogRef.current = null;
          if (sessionTokenRef.current === myToken && phaseRef.current === 'connecting') {
            phaseRef.current = 'error';
            setErrorMessage(
              'සම්බන්ධ වීම කල් ඉකුත් විය. කරුණාකර නැවත උත්සාහ කරන්න. (Connection timed out. Please try again.)'
            );
            setStatus('error');
            cleanupResources({ notifyPartner: true, stopMic: true });
          }
        }, 18000);
      };

      const tryMatchWithPeer = (otherId) => {
        if (sessionTokenRef.current !== myToken) return;
        if (!otherId || otherId === myPeerId) return;
        if (phaseRef.current !== 'searching') return;
        if (isPeerIgnored(otherId)) return;

        if (myPeerId < otherId) {
          // Deterministic initiator: propose atomic match
          const proposedCallId = `${myPeerId}_${otherId}_${Date.now().toString(36)}`;
          phaseRef.current = 'proposing';
          partnerIdRef.current = otherId;
          callIdRef.current = proposedCallId;

          channel.send({
            type: 'broadcast',
            event: 'webrtc-signal',
            payload: {
              target: otherId,
              sender: myPeerId,
              callId: proposedCallId,
              signal: { type: 'match-propose', callId: proposedCallId },
            },
          });

          if (proposeTimeoutRef.current) clearTimeout(proposeTimeoutRef.current);
          proposeTimeoutRef.current = setTimeout(() => {
            proposeTimeoutRef.current = null;
            if (
              sessionTokenRef.current === myToken &&
              phaseRef.current === 'proposing' &&
              partnerIdRef.current === otherId
            ) {
              ignoredPeersRef.current.set(otherId, Date.now() + 3500);
              partnerIdRef.current = null;
              callIdRef.current = null;
              phaseRef.current = 'searching';
              scanPresenceForMatch();
            }
          }, 2500);
        } else {
          // Prompt the smaller-ID peer to propose immediately rather than waiting for interval tick
          const lastSent = lastTargetedPingRef.current.get(otherId) || 0;
          if (Date.now() - lastSent > 800) {
            lastTargetedPingRef.current.set(otherId, Date.now());
            channel.send({
              type: 'broadcast',
              event: 'webrtc-signal',
              payload: {
                target: otherId,
                sender: myPeerId,
                signal: { type: 'ping' },
              },
            });
          }
        }
      };

      const scanPresenceForMatch = () => {
        if (sessionTokenRef.current !== myToken || phaseRef.current !== 'searching') return;
        const state = channel.presenceState() || {};
        for (const key of Object.keys(state)) {
          if (key === myPeerId || isPeerIgnored(key)) continue;
          const entries = state[key];
          if (Array.isArray(entries) && entries.some((e) => e && e.state === 'searching')) {
            tryMatchWithPeer(key);
            if (phaseRef.current !== 'searching') break;
          }
        }
      };

      const leaveSearchingPool = () => {
        if (pingIntervalRef.current) {
          clearInterval(pingIntervalRef.current);
          pingIntervalRef.current = null;
        }
        setVoiceWaitingState(false);
        channel
          .track({ peerId: myPeerId, state: 'in_call', ts: Date.now() })
          .catch(() => {});
      };

      // Guard against lobby connection hanging silently
      lobbyTimeoutRef.current = setTimeout(() => {
        lobbyTimeoutRef.current = null;
        if (sessionTokenRef.current === myToken && phaseRef.current === 'connecting_lobby') {
          phaseRef.current = 'error';
          setErrorMessage(
            'ඇමතුම් සේවාවට සම්බන්ධ වීමට නොහැකි විය. අන්තර්ජාල සම්බන්ධතාවය පරීක්ෂා කර නැවත උත්සාහ කරන්න. (Realtime lobby connection timed out.)'
          );
          setStatus('error');
          cleanupResources({ notifyPartner: false, stopMic: true });
        }
      }, 35000);

      channel
        .on('presence', { event: 'sync' }, () => scanPresenceForMatch())
        .on('presence', { event: 'join' }, () => scanPresenceForMatch())
        .on('broadcast', { event: 'webrtc-signal' }, async ({ payload }) => {
          if (sessionTokenRef.current !== myToken || !payload || !payload.signal) return;
          if (payload.target !== myPeerId && payload.target !== 'all') return;

          const { sender, signal } = payload;
          if (!sender || sender === myPeerId) return;

          if (signal.type === 'ping') {
            if (phaseRef.current === 'searching') {
              tryMatchWithPeer(sender);
            }
            return;
          }

          if (signal.type === 'match-propose') {
            if (phaseRef.current === 'searching') {
              phaseRef.current = 'connecting';
              partnerIdRef.current = sender;
              callIdRef.current = signal.callId;
              setStatus('connecting');
              leaveSearchingPool();

              await initializeWebRTC(false, sender, signal.callId, myToken);
              if (sessionTokenRef.current !== myToken) return;

              channel.send({
                type: 'broadcast',
                event: 'webrtc-signal',
                payload: {
                  target: sender,
                  sender: myPeerId,
                  callId: signal.callId,
                  signal: { type: 'match-accept', callId: signal.callId },
                },
              });

              beginConnectingTimers(signal.callId, sender, false);
            } else {
              channel.send({
                type: 'broadcast',
                event: 'webrtc-signal',
                payload: {
                  target: sender,
                  sender: myPeerId,
                  callId: signal.callId,
                  signal: { type: 'match-reject', callId: signal.callId },
                },
              });
            }
            return;
          }

          if (signal.type === 'match-reject') {
            if (
              phaseRef.current === 'proposing' &&
              partnerIdRef.current === sender &&
              callIdRef.current === signal.callId
            ) {
              if (proposeTimeoutRef.current) {
                clearTimeout(proposeTimeoutRef.current);
                proposeTimeoutRef.current = null;
              }
              ignoredPeersRef.current.set(sender, Date.now() + 2500);
              partnerIdRef.current = null;
              callIdRef.current = null;
              phaseRef.current = 'searching';
              scanPresenceForMatch();
            }
            return;
          }

          if (signal.type === 'match-accept') {
            if (
              phaseRef.current === 'proposing' &&
              partnerIdRef.current === sender &&
              callIdRef.current === signal.callId
            ) {
              if (proposeTimeoutRef.current) {
                clearTimeout(proposeTimeoutRef.current);
                proposeTimeoutRef.current = null;
              }
              phaseRef.current = 'connecting';
              setStatus('connecting');
              leaveSearchingPool();

              beginConnectingTimers(signal.callId, sender, true);
              await initializeWebRTC(true, sender, signal.callId, myToken);
            }
            return;
          }

          // All in-call signals must match our locked partner and callId
          if (
            sender !== partnerIdRef.current ||
            (signal.callId && callIdRef.current && signal.callId !== callIdRef.current)
          ) {
            return;
          }

          if (signal.type === 'offer') {
            if (relayActiveRef.current) return;
            let pc = peerConnectionRef.current;
            if (!pc) {
              pc = await initializeWebRTC(false, sender, callIdRef.current, myToken);
            }
            if (!pc || sessionTokenRef.current !== myToken) return;

            await pc.setRemoteDescription(
              new RTCSessionDescription({
                type: signal.sdpType || 'offer',
                sdp: signal.sdp,
              })
            );
            await flushCandidates(pc);
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            if (sessionTokenRef.current !== myToken) return;

            channel.send({
              type: 'broadcast',
              event: 'webrtc-signal',
              payload: {
                target: sender,
                sender: myPeerId,
                callId: callIdRef.current,
                signal: {
                  type: 'answer',
                  callId: callIdRef.current,
                  sdpType: answer.type,
                  sdp: answer.sdp,
                },
              },
            });
          } else if (signal.type === 'answer') {
            if (relayActiveRef.current) return;
            const pc = peerConnectionRef.current;
            if (pc && pc.signalingState === 'have-local-offer') {
              await pc.setRemoteDescription(
                new RTCSessionDescription({
                  type: signal.sdpType || 'answer',
                  sdp: signal.sdp,
                })
              );
              await flushCandidates(pc);
            }
          } else if (signal.type === 'candidate') {
            if (relayActiveRef.current || !signal.candidate) return;
            const pc = peerConnectionRef.current;
            if (pc && pc.remoteDescription && pc.remoteDescription.type) {
              try {
                await pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
              } catch (e) {
                console.warn('[Voice] addIceCandidate failed:', e);
              }
            } else {
              pendingCandidatesRef.current.push(signal.candidate);
            }
          } else if (signal.type === 'switch-relay') {
            await activateRelayFallback(callIdRef.current, sender, myToken, false);
          } else if (signal.type === 'hangup') {
            phaseRef.current = 'ended';
            setEndedNotice('අනෙක් පාර්ශවය ඇමතුම අවසන් කළේය. (Other caller ended the call.)');
            setStatus('ended');
            await cleanupResources({ notifyPartner: false, stopMic: true });
          }
        })
        .subscribe(async (subStatus, err) => {
          if (sessionTokenRef.current !== myToken) return;
          console.log('[Voice] Matchmaking channel status:', subStatus, err || '');

          if (subStatus === 'SUBSCRIBED') {
            if (lobbyTimeoutRef.current) {
              clearTimeout(lobbyTimeoutRef.current);
              lobbyTimeoutRef.current = null;
            }

            if (phaseRef.current === 'searching') {
              // Channel auto-rejoined after a transient drop: re-advertise ourselves
              setVoiceWaitingState(true);
              channel
                .track({ peerId: myPeerId, state: 'searching', ts: Date.now() })
                .catch(() => {});
              return;
            }
            if (phaseRef.current !== 'connecting_lobby') return;
            phaseRef.current = 'searching';
            setStatus('searching');

            setVoiceWaitingState(true);
            try {
              await channel.track({
                peerId: myPeerId,
                state: 'searching',
                ts: Date.now(),
              });
            } catch (trackErr) {
              console.warn('[Voice] Presence track warning:', trackErr);
            }

            const sendPing = () => {
              if (
                sessionTokenRef.current === myToken &&
                (phaseRef.current === 'searching' || phaseRef.current === 'proposing')
              ) {
                if (phaseRef.current === 'searching') {
                  channel.send({
                    type: 'broadcast',
                    event: 'webrtc-signal',
                    payload: {
                      target: 'all',
                      sender: myPeerId,
                      signal: { type: 'ping' },
                    },
                  });
                  scanPresenceForMatch();
                }
                sendVoiceWaitingPing();
              }
            };

            sendPing();
            pingIntervalRef.current = setInterval(sendPing, 2000);
          } else if (subStatus === 'CHANNEL_ERROR' || subStatus === 'TIMED_OUT') {
            console.warn(
              '[Voice] Join problem:',
              subStatus,
              'socket:',
              voiceSupabase.realtime.connectionState(),
              'channels:',
              voiceSupabase.getChannels().map((c) => `${c.topic}=${c.state}`)
            );
            // Phoenix automatically re-joins with backoff. While we are still joining the lobby,
            // treat this as transient and let the lobby timer decide when to give up.
            if (phaseRef.current === 'connecting_lobby' || phaseRef.current === 'searching') {
              return;
            }
            if (lobbyTimeoutRef.current) {
              clearTimeout(lobbyTimeoutRef.current);
              lobbyTimeoutRef.current = null;
            }
            const detail = err?.message ? ` (${err.message})` : '';
            phaseRef.current = 'error';
            setErrorMessage(
              `ඇමතුම් නාලිකාවට සම්බන්ධ වීමට නොහැකි විය${detail}. Supabase Realtime public channels සක්‍රිය කර ඇත්දැයි පරීක්ෂා කරන්න.`
            );
            setStatus('error');
            cleanupResources({ notifyPartner: false, stopMic: true });
          }
        });
    } catch (err) {
      if (sessionTokenRef.current !== myToken) return;
      console.error('[Voice] Error accessing mic or setting up call:', err);
      phaseRef.current = 'error';
      if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
        setErrorMessage(
          'මයික්‍රෆෝනයට අවසර ලබා දී නැත. බ්‍රව්සරයේ ලිපින තීරුවෙන් මයික්‍රෆෝනයට අවසර ලබා දී නැවත උත්සාහ කරන්න. (Microphone permission denied.)'
        );
      } else if (err?.name === 'NotFoundError') {
        setErrorMessage(
          'මයික්‍රෆෝනයක් හමු නොවීය. කරුණාකර මයික්‍රෆෝනයක් සම්බන්ධ කර නැවත උත්සාහ කරන්න. (No microphone found.)'
        );
      } else {
        setErrorMessage(
          `මයික්‍රෆෝනය හෝ ඇමතුම ආරම්භ කිරීමට නොහැකි විය. (${err?.message || 'Setup failed'})`
        );
      }
      setStatus('error');
      cleanupResources({ notifyPartner: false, stopMic: true });
    }
  }, [activateRelayFallback, cleanupResources, initializeWebRTC]);

  if (!isOpen) return null;

  const isWaitingSpin =
    status === 'requesting_mic' ||
    status === 'connecting_lobby' ||
    status === 'searching' ||
    status === 'connecting';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-fade-in">
      <div className="bg-[#FAF6EE] w-full max-w-sm rounded-2xl shadow-2xl overflow-hidden border border-[#3c332f] relative">
        <div className="p-6 flex flex-col items-center">
          <h2 className="text-2xl font-serif font-bold text-[#2a2421] mb-2">
            නිර්නාම ඇමතුම්
          </h2>

          <div className="text-sm text-[#665345] mb-6 text-center px-2 min-h-[48px] flex flex-col items-center justify-center">
            {status === 'idle' && (
              <>
                <span>අහඹු ලෙස සම්බන්ධ වී කතා කරන්න (Talk anonymously)</span>
                {isCallWaiting && (
                  <span className="text-xs font-semibold text-green-700 mt-1 animate-pulse">
                    ● දැන් කෙනෙකු කතා කිරීමට රැඳී සිටී! (Someone is waiting now!)
                  </span>
                )}
              </>
            )}
            {status === 'requesting_mic' && (
              <span>මයික්‍රොෆෝනයට අවසර දෙන්න... (Allow mic in browser...)</span>
            )}
            {status === 'connecting_lobby' && (
              <span>ඇමතුම් සේවාවට සම්බන්ධ වෙමින්... (Joining voice lobby...)</span>
            )}
            {status === 'searching' && (
              <>
                <span className="font-medium text-[#b24c32]">
                  මයික්‍රෆෝනය සූදානම්! සම්බන්ධ වීමට කෙනෙකු සොයමින්...
                </span>
                <span className="text-xs text-[#8c7362] mt-1">
                  Mic active. Waiting for another person to click call...
                </span>
              </>
            )}
            {status === 'connecting' && (
              <span className="font-medium text-[#2a2421]">
                කෙනෙකු හමුවිය! හඬ සම්බන්ධ කරමින්... (Matched! Connecting audio...)
              </span>
            )}
            {status === 'connected' && (
              <>
                <span className="font-semibold text-green-700">
                  සම්බන්ධ විය! කතා කරන්න (Connected!)
                </span>
                <span className="text-xs font-mono text-[#665345] mt-1">
                  {formatDuration(callSeconds)} · {transportMode === 'relay' ? 'Relay' : 'P2P'}
                </span>
              </>
            )}
            {status === 'ended' && (
              <span className="font-medium text-[#665345]">{endedNotice}</span>
            )}
            {status === 'error' && (
              <span className="font-medium text-[#b24c32]">
                සම්බන්ධ වීමේ දෝෂයක් (Connection Error)
              </span>
            )}
          </div>

          <div className="w-24 h-24 rounded-full bg-[#f5eedf] border-2 border-[#b24c32]/30 flex items-center justify-center mb-6 relative">
            {(status === 'searching' || status === 'requesting_mic') && (
              <div className="absolute inset-0 rounded-full border-2 border-[#b24c32] animate-ping opacity-75" />
            )}
            {status === 'connected' ? (
              <div className="w-full h-full rounded-full bg-green-100 flex items-center justify-center">
                {isMuted ? (
                  <MicOff className="w-10 h-10 text-gray-500" />
                ) : (
                  <Mic className="w-10 h-10 text-green-600 animate-pulse" />
                )}
              </div>
            ) : status === 'error' ? (
              <AlertCircle className="w-10 h-10 text-[#b24c32]" />
            ) : isWaitingSpin ? (
              <Loader2 className="w-10 h-10 text-[#b24c32] animate-spin" />
            ) : (
              <PhoneForwarded className="w-10 h-10 text-[#665345]" />
            )}
          </div>

          {status === 'error' && errorMessage && (
            <div className="bg-red-50 border border-red-200 rounded-lg p-3 mb-6 text-xs text-red-800 text-center leading-relaxed w-full">
              {errorMessage}
            </div>
          )}

          {status === 'searching' && (
            <div className="bg-[#f5eedf]/70 border border-[#b24c32]/20 rounded-lg p-2.5 mb-6 text-[11px] text-[#665345] text-center leading-relaxed">
              💡 <strong>අත්හදා බැලීමට (To test):</strong> වෙනත් Tab එකකින් හෝ Phone එකකින් මෙම
              වෙබ් අඩවිය විවෘත කර ඇමතුමක් ආරම්භ කරන්න.
            </div>
          )}

          <div className="flex items-center gap-3">
            {status === 'idle' || status === 'ended' || status === 'error' ? (
              <button
                onClick={startSearch}
                className="bg-[#b24c32] text-white px-6 py-3 rounded-full font-medium hover:bg-[#963b23] transition-colors shadow-[2px_2px_0px_#2a2421] active:translate-y-[1px] active:shadow-[1px_1px_0px_#2a2421] flex items-center gap-2 cursor-pointer"
              >
                {status === 'error' || status === 'ended' ? (
                  <>
                    <RefreshCw className="w-5 h-5" />
                    <span>නැවත අමතන්න (Call Again)</span>
                  </>
                ) : (
                  <>
                    <Phone className="w-5 h-5" />
                    <span>ඇමතුමක් ආරම්භ කරන්න</span>
                  </>
                )}
              </button>
            ) : (
              <>
                {status === 'connected' && (
                  <>
                    <button
                      onClick={toggleMute}
                      title={isMuted ? 'Unmute microphone' : 'Mute microphone'}
                      className={`p-4 rounded-full transition-colors shadow-[2px_2px_0px_#2a2421] active:translate-y-[1px] active:shadow-[1px_1px_0px_#2a2421] cursor-pointer ${
                        isMuted
                          ? 'bg-amber-100 text-amber-800 border border-amber-400'
                          : 'bg-gray-100 text-[#2a2421] hover:bg-gray-200'
                      }`}
                    >
                      {isMuted ? <MicOff className="w-6 h-6" /> : <Mic className="w-6 h-6" />}
                    </button>
                    <button
                      onClick={startSearch}
                      title="ඊළඟ කෙනා (Skip to next caller)"
                      className="p-4 rounded-full bg-[#f5eedf] text-[#2a2421] hover:bg-[#eadcb9] border border-[#3c332f]/30 transition-colors shadow-[2px_2px_0px_#2a2421] active:translate-y-[1px] active:shadow-[1px_1px_0px_#2a2421] cursor-pointer"
                    >
                      <SkipForward className="w-6 h-6" />
                    </button>
                  </>
                )}
                <button
                  onClick={handleHangup}
                  title="ඇමතුම විසන්ධි කරන්න (Hang up)"
                  className="bg-red-500 text-white p-4 rounded-full hover:bg-red-600 transition-colors shadow-[2px_2px_0px_#2a2421] active:translate-y-[1px] active:shadow-[1px_1px_0px_#2a2421] cursor-pointer"
                >
                  <PhoneOff className="w-6 h-6" />
                </button>
              </>
            )}
          </div>
        </div>

        <button
          onClick={handleClose}
          className="absolute top-4 right-4 text-gray-400 hover:text-gray-600 cursor-pointer"
          aria-label="Close voice chat modal"
        >
          ✕
        </button>
      </div>

      <audio ref={audioRef} autoPlay playsInline />
    </div>
  );
}
