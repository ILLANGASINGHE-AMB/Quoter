import { createFreshVoiceChannel, safeRemoveVoiceChannel } from '../supabaseClient';

const TARGET_SAMPLE_RATE = 12000;
const CHUNK_SAMPLES = 1536; // ~128ms per packet (~7.8 packets/sec)

// Precompute ITU-T G.711 mu-law decode lookup table
const MU_LAW_DECODE_TABLE = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const uVal = (~i) & 0xff;
  const sign = uVal & 0x80;
  const exponent = (uVal >> 4) & 0x07;
  const mantissa = uVal & 0x0f;
  let pcm = ((mantissa << 3) + 0x84) << exponent;
  pcm -= 0x84;
  MU_LAW_DECODE_TABLE[i] = (sign ? -pcm : pcm) / 32767;
}

function encodeMuLawSample(sample) {
  const BIAS = 0x84;
  const CLIP = 32635;
  const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample;
  let pcm = Math.round(clamped * 32767);
  let sign = 0;
  if (pcm < 0) {
    sign = 0x80;
    pcm = -pcm;
  }
  if (pcm > CLIP) pcm = CLIP;
  pcm += BIAS;
  let exponent = 7;
  for (let expMask = 0x4000; (pcm & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {
    // find top bit
  }
  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

function uint8ToBase64(bytes) {
  let binary = '';
  const len = bytes.length;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToUint8(b64) {
  const binary = atob(b64);
  const len = binary.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Starts a full-duplex Web Audio relay over a dedicated Supabase Realtime channel.
 * Used automatically when direct WebRTC P2P ICE fails (e.g. Symmetric CGNAT,
 * router lacking NAT hairpinning, or Brave Shields blocking host candidates).
 */
export async function startRealtimeAudioRelay({
  callId,
  peerId,
  localStream,
  isMutedRef,
  onConnected,
  onError,
}) {
  let stopped = false;
  let channelReady = false;
  let audioCtx = null;
  let sourceNode = null;
  let processorNode = null;
  let muteSinkGain = null;
  let relayChannel = null;
  let nextPlayTime = 0;

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    channelReady = false;

    try {
      if (processorNode) {
        processorNode.onaudioprocess = null;
        processorNode.disconnect();
      }
      if (sourceNode) sourceNode.disconnect();
      if (muteSinkGain) muteSinkGain.disconnect();
    } catch {
      // Ignore audio node disconnect errors
    }

    if (audioCtx && audioCtx.state !== 'closed') {
      try {
        await audioCtx.close();
      } catch {
        // Ignore close errors
      }
    }
    audioCtx = null;

    if (relayChannel) {
      const ch = relayChannel;
      relayChannel = null;
      await safeRemoveVoiceChannel(ch);
    }
  };

  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('Web Audio API not supported in this browser');
    }

    audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    const topic = `voice-relay-${callId}`;
    relayChannel = await createFreshVoiceChannel(topic, {
      config: {
        broadcast: { self: false, ack: false },
      },
    });

    const playIncomingPacket = (b64Data, sampleRate = TARGET_SAMPLE_RATE) => {
      if (stopped || !audioCtx || audioCtx.state === 'closed') return;
      try {
        if (audioCtx.state === 'suspended') {
          audioCtx.resume().catch(() => {});
        }
        const encoded = base64ToUint8(b64Data);
        if (encoded.length === 0) return;

        const buffer = audioCtx.createBuffer(1, encoded.length, sampleRate);
        const channelData = buffer.getChannelData(0);
        for (let i = 0; i < encoded.length; i++) {
          channelData[i] = MU_LAW_DECODE_TABLE[encoded[i]];
        }

        const src = audioCtx.createBufferSource();
        src.buffer = buffer;
        src.connect(audioCtx.destination);

        const now = audioCtx.currentTime;
        if (nextPlayTime < now || nextPlayTime > now + 0.5) {
          nextPlayTime = now + 0.09; // 90ms jitter buffer
        }
        src.start(nextPlayTime);
        nextPlayTime += buffer.duration;
      } catch (err) {
        console.warn('[VoiceRelay] playback error:', err);
      }
    };

    relayChannel
      .on('broadcast', { event: 'audio' }, ({ payload }) => {
        if (stopped || !payload || payload.sender === peerId || !payload.d) return;
        playIncomingPacket(payload.d, payload.sr || TARGET_SAMPLE_RATE);
      })
      .subscribe((status, err) => {
        if (stopped) return;
        if (status === 'SUBSCRIBED') {
          channelReady = true;
          if (onConnected) onConnected();
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          console.error('[VoiceRelay] channel error:', status, err);
          if (onError) onError(err || new Error(`Relay channel ${status}`));
        }
      });

    // Capture & downsample local microphone stream
    if (localStream) {
      sourceNode = audioCtx.createMediaStreamSource(localStream);
      processorNode = audioCtx.createScriptProcessor(2048, 1, 1);
      muteSinkGain = audioCtx.createGain();
      muteSinkGain.gain.value = 0;

      const inputRate = audioCtx.sampleRate;
      const ratio = inputRate / TARGET_SAMPLE_RATE;
      const outBuffer = new Uint8Array(CHUNK_SAMPLES);
      let outOffset = 0;
      let sampleCursor = 0;

      processorNode.onaudioprocess = (event) => {
        if (stopped || !channelReady || !relayChannel) return;
        if (isMutedRef && isMutedRef.current) {
          outOffset = 0;
          return;
        }

        const input = event.inputBuffer.getChannelData(0);
        const inLen = input.length;

        while (sampleCursor < inLen) {
          const start = Math.floor(sampleCursor);
          const nextCursor = sampleCursor + ratio;
          const end = Math.min(inLen, Math.max(start + 1, Math.floor(nextCursor)));
          let sum = 0;
          for (let i = start; i < end; i++) {
            sum += input[i];
          }
          const avg = sum / (end - start);
          outBuffer[outOffset++] = encodeMuLawSample(avg);

          if (outOffset >= CHUNK_SAMPLES) {
            const packet = uint8ToBase64(outBuffer);
            outOffset = 0;
            relayChannel.send({
              type: 'broadcast',
              event: 'audio',
              payload: {
                sender: peerId,
                sr: TARGET_SAMPLE_RATE,
                d: packet,
              },
            });
          }

          sampleCursor = nextCursor;
        }
        sampleCursor -= inLen;
      };

      sourceNode.connect(processorNode);
      processorNode.connect(muteSinkGain);
      muteSinkGain.connect(audioCtx.destination);
    }

    return { stop };
  } catch (err) {
    await stop();
    throw err;
  }
}
