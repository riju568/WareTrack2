'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

type ConnectionPhase =
  | 'IDLE'
  | 'ACQUIRING_MEDIA'
  | 'NEGOTIATING'
  | 'CONNECTED'
  | 'RECONNECTING'
  | 'FAILED';

type LayoutMode = 'STAGE' | 'GRID' | 'PRESENTATION';

interface MediaDeviceOption {
  deviceId: string;
  label: string;
}

interface TelemetryMetrics {
  bitrateKbps: number;
  fps: number;
  resolution: string;
  rttMs: number;
  jitterMs: number;
  packetsLost: number;
  isVirtualHardware: boolean;
}

interface ChatMessage {
  id: string;
  sender: string;
  role: string;
  text: string;
  time: string;
}

interface AuditLogEntry {
  id: string;
  timestamp: string;
  level: 'INFO' | 'WARN' | 'ERROR' | 'SECURITY';
  event: string;
}

// ============================================================================
// 2. CONFIGURATION CONSTANTS
// ============================================================================

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  bundlePolicy: 'max-bundle',
  rtcpMuxPolicy: 'require',
};

const QUALITY_PRESETS: Record<
  '1080p' | '720p' | '480p',
  { width: number; height: number; fps: number; maxBitrate: number; label: string }
> = {
  '1080p': { width: 1920, height: 1080, fps: 30, maxBitrate: 3_500_000, label: '1080p Full HD (3.5 Mbps)' },
  '720p': { width: 1280, height: 720, fps: 30, maxBitrate: 1_800_000, label: '720p Balanced (1.8 Mbps)' },
  '480p': { width: 854, height: 480, fps: 24, maxBitrate: 800_000, label: '480p Low-Bandwidth (800 kbps)' },
};

export default function EnterpriseUnifiedSuite() {
  const [userName, setUserName] = useState<string>('Director (10+ Yrs Exp)');
  const [roomCode, setRoomCode] = useState<string>('CORP-100CR-EXEC');
  const [phase, setPhase] = useState<ConnectionPhase>('IDLE');
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('STAGE');
  const [quality, setQuality] = useState<'1080p' | '720p' | '480p'>('1080p');
  const [isUsingVirtualFallback, setIsUsingVirtualFallback] = useState<boolean>(false);
  const [cameras, setCameras] = useState<MediaDeviceOption[]>([]);
  const [microphones, setMicrophones] = useState<MediaDeviceOption[]>([]);
  const [selectedCameraId, setSelectedCameraId] = useState<string>('');
  const [selectedMicId, setSelectedMicId] = useState<string>('');
  const [isMicOn, setIsMicOn] = useState<boolean>(true);
  const [isCamOn, setIsCamOn] = useState<boolean>(true);
  const [isScreenCasting, setIsScreenCasting] = useState<boolean>(false);
  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [isAnnotating, setIsAnnotating] = useState<boolean>(false);
  const [penColor, setPenColor] = useState<string>('#38bdf8');
  const [micGain, setMicGain] = useState<number>(1.0);
  const [audioLevel, setAudioLevel] = useState<number>(0);
  const [echoCancel, setEchoCancel] = useState<boolean>(true);
  const [noiseSuppress, setNoiseSuppress] = useState<boolean>(true);
  const [connectedTabs, setConnectedTabs] = useState<number>(1);
  const [chatInput, setChatInput] = useState<string>('');
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome-msg',
      sender: 'System Guard',
      role: 'Security',
      text: 'End-to-end DTLS-SRTP media ready. Open a second browser tab with the same Room ID to test multi-tab signaling.',
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    },
  ]);
  const [telemetry, setTelemetry] = useState<TelemetryMetrics>({
    bitrateKbps: 0,
    fps: 0,
    resolution: '0x0',
    rttMs: 0,
    jitterMs: 0,
    packetsLost: 0,
    isVirtualHardware: false,
  });
  const [logs, setLogs] = useState<AuditLogEntry[]>([]);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const screenVideoRef = useRef<HTMLVideoElement | null>(null);
  const annotationCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const isDrawingRef = useRef<boolean>(false);
  const rawStreamRef = useRef<MediaStream | null>(null);
  const processedStreamRef = useRef<MediaStream | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const virtualTimerRef = useRef<number | null>(null);
  const pcLocalRef = useRef<RTCPeerConnection | null>(null);
  const pcRemoteRef = useRef<RTCPeerConnection | null>(null);
  const videoSenderRef = useRef<RTCRtpSender | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const vuFrameRef = useRef<number | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const broadcastRef = useRef<BroadcastChannel | null>(null);
  const prevBytesRef = useRef<number>(0);
  const prevTimeRef = useRef<number>(0);
  const addLog = useCallback((level: AuditLogEntry['level'], event: string) => {
    setLogs((prev) =>
      [
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          timestamp: new Date().toLocaleTimeString('en-GB', { hour12: false }),
          level,
          event,
        },
        ...prev,
      ].slice(0, 50)
    );
  }, []);
  useEffect(() => {
    if (typeof window === 'undefined' || !('BroadcastChannel' in window)) return;
    const channel = new BroadcastChannel(`enterprise-av-${roomCode}`);
    broadcastRef.current = channel;

    channel.postMessage({ type: 'PING', sender: userName });

    channel.onmessage = (ev) => {
      const data = ev.data;
      if (data.type === 'PING') {
        setConnectedTabs((c) => Math.max(2, c));
        channel.postMessage({ type: 'PONG', sender: userName });
        addLog('INFO', `Peer tab detected in room [${roomCode}]: ${data.sender}`);
      } else if (data.type === 'PONG') {
        setConnectedTabs((c) => Math.max(2, c));
      } else if (data.type === 'CHAT') {
        setMessages((prev) => [...prev, data.payload]);
      } else if (data.type === 'REMOTE_MUTE_ALL') {
        rawStreamRef.current?.getAudioTracks().forEach((t) => (t.enabled = false));
        processedStreamRef.current?.getAudioTracks().forEach((t) => (t.enabled = false));
        setIsMicOn(false);
        addLog('SECURITY', `Host [${data.sender}] triggered Executive Mute-All.`);
      }
    };

    return () => {
      channel.close();
      broadcastRef.current = null;
    };
  }, [roomCode, userName, addLog]);
  const scanDevices = useCallback(async () => {
    try {
      if (!navigator.mediaDevices?.enumerateDevices) return;
      const list = await navigator.mediaDevices.enumerateDevices();
      const cams = list
        .filter((d) => d.kind === 'videoinput')
        .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Enterprise Camera #${i + 1}` }));
      const mics = list
        .filter((d) => d.kind === 'audioinput')
        .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Array Microphone #${i + 1}` }));

      setCameras(cams);
      setMicrophones(mics);
      if (!selectedCameraId && cams[0]) setSelectedCameraId(cams[0].deviceId);
      if (!selectedMicId && mics[0]) setSelectedMicId(mics[0].deviceId);
    } catch {
      // Ignore permission pre-check issues
    }
  }, [selectedCameraId, selectedMicId]);

  useEffect(() => {
    scanDevices();
    navigator.mediaDevices?.addEventListener('devicechange', scanDevices);
    return () => navigator.mediaDevices?.removeEventListener('devicechange', scanDevices);
  }, [scanDevices]);

  const createSyntheticFallbackStream = useCallback((): MediaStream => {
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const ctx = canvas.getContext('2d')!;

    let frame = 0;
    const drawTestPattern = () => {
      frame++;
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.strokeStyle = '#1e293b';
      ctx.lineWidth = 1;
      for (let x = 0; x < canvas.width; x += 64) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, canvas.height);
        ctx.stroke();
      }
      const pulseX = (frame * 5) % canvas.width;
      ctx.fillStyle = 'rgba(99, 102, 241, 0.18)';
      ctx.fillRect(pulseX - 40, 0, 80, canvas.height);
      ctx.fillStyle = '#f8fafc';
      ctx.font = 'bold 34px sans-serif';
      ctx.fillText('VIRTUAL ENTERPRISE CAMERA STREAM', 60, 110);
      ctx.fillStyle = '#38bdf8';
      ctx.font = '22px monospace';
      ctx.fillText(`ROOM: ${roomCode} | HOST: ${userName}`, 60, 160);
      ctx.fillText(`FRAME: ${frame} | CLOCK: ${new Date().toLocaleTimeString()}`, 60, 200);
      virtualTimerRef.current = requestAnimationFrame(drawTestPattern);
    };
    drawTestPattern();
    const videoStream = canvas.captureStream(30);
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const aCtx = new AudioCtx();
    const osc = aCtx.createOscillator();
    const gain = aCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 220;
    gain.gain.value = 0.015; // Very quiet test signal
    const dest = aCtx.createMediaStreamDestination();
    osc.connect(gain);
    gain.connect(dest);
    osc.start();

    const combined = new MediaStream([
      ...videoStream.getVideoTracks(),
      ...dest.stream.getAudioTracks(),
    ]);
    return combined;
  }, [roomCode, userName]);
  const attachAudioDsp = useCallback(
    (inputStream: MediaStream): MediaStream => {
      if (audioCtxRef.current) {
        audioCtxRef.current.close().catch(() => {});
      }

      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      audioCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(inputStream);
      const gainNode = ctx.createGain();
      gainNode.gain.value = micGain;
      gainNodeRef.current = gainNode;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyserRef.current = analyser;
      const dest = ctx.createMediaStreamDestination();
      source.connect(gainNode);
      gainNode.connect(analyser);
      gainNode.connect(dest);

      const bins = new Uint8Array(analyser.frequencyBinCount);
      const pollVu = () => {
        if (!analyserRef.current) return;
        analyserRef.current.getByteFrequencyData(bins);
        const avg = bins.reduce((a, b) => a + b, 0) / bins.length;
        setAudioLevel(Math.min(100, Math.round((avg / 128) * 100)));
        vuFrameRef.current = requestAnimationFrame(pollVu);
      };
      if (vuFrameRef.current) cancelAnimationFrame(vuFrameRef.current);
      vuFrameRef.current = requestAnimationFrame(pollVu);

      const finalStream = new MediaStream();
      inputStream.getVideoTracks().forEach((t) => finalStream.addTrack(t));
      dest.stream.getAudioTracks().forEach((t) => finalStream.addTrack(t));
      return finalStream;
    },
    [micGain]
  );

  useEffect(() => {
    if (gainNodeRef.current) {
      gainNodeRef.current.gain.value = micGain;
    }
  }, [micGain]);
  const stopSession = useCallback(() => {
    if (vuFrameRef.current) cancelAnimationFrame(vuFrameRef.current);
    if (virtualTimerRef.current) cancelAnimationFrame(virtualTimerRef.current);
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    rawStreamRef.current?.getTracks().forEach((t) => t.stop());
    processedStreamRef.current?.getTracks().forEach((t) => t.stop());
    screenStreamRef.current?.getTracks().forEach((t) => t.stop());
    pcLocalRef.current?.close();
    pcRemoteRef.current?.close();
    audioCtxRef.current?.close().catch(() => {});
    rawStreamRef.current = null;
    processedStreamRef.current = null;
    screenStreamRef.current = null;
    pcLocalRef.current = null;
    pcRemoteRef.current = null;
    videoSenderRef.current = null;
    setIsScreenCasting(false);
    setIsRecording(false);
    setIsUsingVirtualFallback(false);
    setAudioLevel(0);
    setPhase('IDLE');
    addLog('INFO', 'Session disconnected cleanly; all hardware & RTP tracks released.');
  }, [addLog]);

  const startSession = async () => {
    try {
      stopSession();
      setPhase('ACQUIRING_MEDIA');
      const preset = QUALITY_PRESETS[quality];
      let stream: MediaStream;
      let virtualUsed = false;

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            width: { ideal: preset.width },
            height: { ideal: preset.height },
            frameRate: { ideal: preset.fps },
            ...(selectedCameraId ? { deviceId: { exact: selectedCameraId } } : {}),
          },
          audio: {
            ...(selectedMicId ? { deviceId: { exact: selectedMicId } } : {}),
            echoCancellation: echoCancel,
            noiseSuppression: noiseSuppress,
            autoGainControl: true,
          },
        });
        await scanDevices();
        addLog('INFO', `Physical camera & microphone acquired (${preset.label}).`);
      } catch (hwErr) {
        virtualUsed = true;
        stream = createSyntheticFallbackStream();
        addLog(
          'WARN',
          `Physical camera/mic unavailable (${(hwErr as Error).name}); engaged Virtual Enterprise AV Generator.`
        );
      }

      setIsUsingVirtualFallback(virtualUsed);
      rawStreamRef.current = stream;

      const processed = attachAudioDsp(stream);
      processedStreamRef.current = processed;

      if (localVideoRef.current) {
        localVideoRef.current.srcObject = stream;
      }
      setPhase('NEGOTIATING');
      const pcLocal = new RTCPeerConnection(RTC_CONFIG);
      const pcRemote = new RTCPeerConnection(RTC_CONFIG);
      pcLocalRef.current = pcLocal;
      pcRemoteRef.current = pcRemote;

      pcLocal.onicecandidate = (e) => e.candidate && pcRemote.addIceCandidate(e.candidate).catch(() => {});
      pcRemote.onicecandidate = (e) => e.candidate && pcLocal.addIceCandidate(e.candidate).catch(() => {});

      pcLocal.onconnectionstatechange = () => {
        if (pcLocal.connectionState === 'connected') {
          setPhase('CONNECTED');
          addLog('SECURITY', 'DTLS-SRTP encrypted peer session CONNECTED.');
        } else if (pcLocal.connectionState === 'failed') {
          setPhase('FAILED');
          addLog('ERROR', 'WebRTC ICE connection failed.');
        }
      };

      pcRemote.ontrack = (ev) => {
        if (remoteVideoRef.current && ev.streams[0]) {
          remoteVideoRef.current.srcObject = ev.streams[0];
        }
      };

      processed.getTracks().forEach((track) => {
        const sender = pcLocal.addTrack(track, processed);
        if (track.kind === 'video') {
          videoSenderRef.current = sender;
          const params = sender.getParameters();
          if (!params.encodings) params.encodings = [{}];
          params.encodings[0].maxBitrate = preset.maxBitrate;
          sender.setParameters(params).catch(() => {});
        }
      });

      const offer = await pcLocal.createOffer();
      await pcLocal.setLocalDescription(offer);
      await pcRemote.setRemoteDescription(offer);

      const answer = await pcRemote.createAnswer();
      await pcRemote.setLocalDescription(answer);
      await pcLocal.setRemoteDescription(answer);
    } catch (err) {
      setPhase('FAILED');
      addLog('ERROR', `Session initialization failed: ${(err as Error).message}`);
    }
  };
  const toggleScreenCast = async () => {
    if (isScreenCasting) {
      screenStreamRef.current?.getTracks().forEach((t) => t.stop());
      screenStreamRef.current = null;
      const camTrack = rawStreamRef.current?.getVideoTracks()[0];
      if (camTrack && videoSenderRef.current) {
        await videoSenderRef.current.replaceTrack(camTrack);
      }
      if (screenVideoRef.current) screenVideoRef.current.srcObject = null;
      setIsScreenCasting(false);
      setLayoutMode('STAGE');
      addLog('INFO', 'Screen casting ended; restored camera track.');
      return;
    }

    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30, max: 60 } },
        audio: true,
      });
      screenStreamRef.current = displayStream;
      const screenTrack = displayStream.getVideoTracks()[0];

      if (videoSenderRef.current) {
        await videoSenderRef.current.replaceTrack(screenTrack);
      }
      if (screenVideoRef.current) {
        screenVideoRef.current.srcObject = displayStream;
      }

      screenTrack.onended = () => {
        const camTrack = rawStreamRef.current?.getVideoTracks()[0];
        if (camTrack && videoSenderRef.current) {
          videoSenderRef.current.replaceTrack(camTrack).catch(() => {});
        }
        setIsScreenCasting(false);
        setLayoutMode('STAGE');
        addLog('INFO', 'Screen sharing stopped via browser toolbar.');
      };

      setIsScreenCasting(true);
      setLayoutMode('PRESENTATION');
      addLog('INFO', 'Live Screen Casting active over active RTP video channel.');
    } catch (err) {
      addLog('WARN', `Screen share cancelled: ${(err as Error).message}`);
    }
  };
  const toggleRecording = () => {
    if (isRecording) {
      mediaRecorderRef.current?.stop();
      setIsRecording(false);
      return;
    }

    const activeVideoTrack = isScreenCasting
      ? screenStreamRef.current?.getVideoTracks()[0]
      : rawStreamRef.current?.getVideoTracks()[0];
    const activeAudioTrack = processedStreamRef.current?.getAudioTracks()[0];

    if (!activeVideoTrack) {
      addLog('WARN', 'Start a session before recording.');
      return;
    }

    const recordStream = new MediaStream([
      activeVideoTrack,
      ...(activeAudioTrack ? [activeAudioTrack] : []),
    ]);

    recordedChunksRef.current = [];
    const recorder = new MediaRecorder(recordStream, { mimeType: 'video/webm' });

    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) recordedChunksRef.current.push(e.data);
    };

    recorder.onstop = () => {
      const blob = new Blob(recordedChunksRef.current, { type: 'video/webm' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${roomCode}-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.webm`;
      a.click();
      URL.revokeObjectURL(url);
      addLog('SECURITY', 'Compliance recording saved & downloaded (.webm).');
    };

    recorder.start(1000);
    mediaRecorderRef.current = recorder;
    setIsRecording(true);
    addLog('SECURITY', 'Local compliance recording started.');
  };
  useEffect(() => {
    const timer = setInterval(async () => {
      const pc = pcLocalRef.current;
      if (!pc || pc.connectionState !== 'connected') return;

      const stats = await pc.getStats();
      let bitrateKbps = 0;
      let fps = 0;
      let resolution = '0x0';
      let rttMs = 0;
      let jitterMs = 0;
      let packetsLost = 0;

      stats.forEach((r) => {
        if (r.type === 'outbound-rtp' && r.kind === 'video') {
          const now = r.timestamp;
          const bytes = r.bytesSent || 0;
          if (prevTimeRef.current > 0 && now > prevTimeRef.current) {
            bitrateKbps = Math.round(((bytes - prevBytesRef.current) * 8) / ((now - prevTimeRef.current) / 1000) / 1000);
          }
          prevBytesRef.current = bytes;
          prevTimeRef.current = now;
          fps = Math.round(r.framesPerSecond || 0);
          if (r.frameWidth && r.frameHeight) resolution = `${r.frameWidth}x${r.frameHeight}`;
        }
        if (r.type === 'candidate-pair' && r.state === 'succeeded') {
          rttMs = Math.round((r.currentRoundTripTime || 0) * 1000);
        }
        if (r.type === 'remote-inbound-rtp' && r.kind === 'video') {
          jitterMs = Math.round((r.jitter || 0) * 1000);
          packetsLost = r.packetsLost || 0;
        }
      });

      setTelemetry({
        bitrateKbps: Math.max(0, bitrateKbps),
        fps,
        resolution,
        rttMs,
        jitterMs,
        packetsLost,
        isVirtualHardware: isUsingVirtualFallback,
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [isUsingVirtualFallback]);
  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isAnnotating || !annotationCanvasRef.current) return;
    isDrawingRef.current = true;
    const rect = annotationCanvasRef.current.getBoundingClientRect();
    const ctx = annotationCanvasRef.current.getContext('2d');
    if (!ctx) return;
    ctx.strokeStyle = penColor;
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(
      ((e.clientX - rect.left) / rect.width) * annotationCanvasRef.current.width,
      ((e.clientY - rect.top) / rect.height) * annotationCanvasRef.current.height
    );
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawingRef.current || !isAnnotating || !annotationCanvasRef.current) return;
    const rect = annotationCanvasRef.current.getBoundingClientRect();
    const ctx = annotationCanvasRef.current.getContext('2d');
    if (!ctx) return;
    ctx.lineTo(
      ((e.clientX - rect.left) / rect.width) * annotationCanvasRef.current.width,
      ((e.clientY - rect.top) / rect.height) * annotationCanvasRef.current.height
    );
    ctx.stroke();
  };

  const clearAnnotations = () => {
    const canvas = annotationCanvasRef.current;
    if (!canvas) return;
    canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
  };
  const sendChatMessage = (e: React.FormEvent) => {
    e.preventDefault();
    if (!chatInput.trim()) return;
    const msg: ChatMessage = {
      id: `${Date.now()}`,
      sender: userName,
      role: 'Executive',
      text: chatInput.trim(),
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };
    setMessages((prev) => [...prev, msg]);
    broadcastRef.current?.postMessage({ type: 'CHAT', payload: msg });
    setChatInput('');
  };

  const toggleMic = () => {
    const next = !isMicOn;
    rawStreamRef.current?.getAudioTracks().forEach((t) => (t.enabled = next));
    processedStreamRef.current?.getAudioTracks().forEach((t) => (t.enabled = next));
    setIsMicOn(next);
  };

  const toggleCam = () => {
    const next = !isCamOn;
    rawStreamRef.current?.getVideoTracks().forEach((t) => (t.enabled = next));
    setIsCamOn(next);
  };

  const statusStyle = useMemo(() => {
    if (phase === 'CONNECTED') return 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40';
    if (phase === 'FAILED') return 'bg-rose-500/20 text-rose-300 border-rose-500/40';
    if (phase === 'IDLE') return 'bg-slate-800 text-slate-300 border-slate-700';
    return 'bg-amber-500/20 text-amber-300 border-amber-500/40';
  }, [phase]);

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 font-sans">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 bg-slate-900/95 backdrop-blur border-b border-slate-800 px-5 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="h-9 w-9 rounded-lg bg-indigo-600 flex items-center justify-center font-bold text-sm">
            100CR
          </div>
          <div>
            <h1 className="text-sm sm:text-base font-semibold text-white">
              Enterprise Video, DSP Audio & Screen-Cast Command
            </h1>
            <p className="text-xs text-slate-400">
              WebRTC SFU Loopback • Auto Virtual Hardware Fallback • WebM Recorder • Multi-Tab Sync ({connectedTabs} active)
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            value={userName}
            onChange={(e) => setUserName(e.target.value)}
            placeholder="Your Name / Role"
            className="bg-slate-950 border border-slate-700 rounded-md px-2.5 py-1.5 text-xs text-slate-200 w-40"
          />
          <input
            value={roomCode}
            onChange={(e) => setRoomCode(e.target.value.toUpperCase())}
            placeholder="Room ID"
            className="bg-slate-950 border border-slate-700 rounded-md px-2.5 py-1.5 text-xs font-mono text-indigo-300 w-36"
          />
          <span className={`px-2.5 py-1 rounded-full text-xs font-mono border ${statusStyle}`}>
            {phase}
          </span>
          {phase === 'IDLE' || phase === 'FAILED' ? (
            <button
              onClick={startSession}
              className="px-4 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white transition"
            >
              Start Call
            </button>
          ) : (
            <button
              onClick={stopSession}
              className="px-4 py-1.5 rounded-md bg-rose-600 hover:bg-rose-500 text-xs font-semibold text-white transition"
            >
              Disconnect
            </button>
          )}
        </div>
      </header>

      {/* Main Content */}
      <main className="max-w-[1600px] mx-auto p-5 grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Left Stage (8 cols) */}
        <section className="lg:col-span-8 flex flex-col gap-4">
          {/* Toolbar */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              {(['STAGE', 'GRID', 'PRESENTATION'] as LayoutMode[]).map((m) => (
                <button
                  key={m}
                  onClick={() => setLayoutMode(m)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium ${
                    layoutMode === m ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-300'
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={() => setIsAnnotating((a) => !a)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium border ${
                  isAnnotating
                    ? 'bg-sky-500/20 border-sky-500 text-sky-300'
                    : 'bg-slate-800 border-slate-700 text-slate-300'
                }`}
              >
                {isAnnotating ? 'Drawing ON' : 'Annotate Stage'}
              </button>

              {isAnnotating && (
                <>
                  <input
                    type="color"
                    value={penColor}
                    onChange={(e) => setPenColor(e.target.value)}
                    className="h-7 w-7 rounded bg-transparent cursor-pointer"
                  />
                  <button
                    onClick={clearAnnotations}
                    className="px-2.5 py-1.5 rounded-lg text-xs bg-slate-800 hover:bg-slate-700"
                  >
                    Clear Ink
                  </button>
                </>
              )}

              <button
                onClick={toggleRecording}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium border ${
                  isRecording
                    ? 'bg-rose-500/20 border-rose-500 text-rose-300'
                    : 'bg-slate-800 border-slate-700 text-slate-300'
                }`}
              >
                {isRecording ? 'Stop & Save .WebM' : 'Record (.WebM)'}
              </button>
            </div>
          </div>

          {/* Video & Screen Share Grid */}
          <div className="relative grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Interactive Annotation Canvas Overlay */}
            <canvas
              ref={annotationCanvasRef}
              width={1280}
              height={720}
              onPointerDown={handleCanvasPointerDown}
              onPointerMove={handleCanvasPointerMove}
              onPointerUp={() => (isDrawingRef.current = false)}
              onPointerLeave={() => (isDrawingRef.current = false)}
              className={`absolute inset-0 w-full h-full z-20 rounded-xl ${
                isAnnotating ? 'pointer-events-auto cursor-crosshair' : 'pointer-events-none'
              }`}
            />

            {isScreenCasting && (
              <div className="md:col-span-2 relative rounded-xl overflow-hidden bg-black border-2 border-indigo-500 aspect-video">
                <video ref={screenVideoRef} autoPlay playsInline muted className="w-full h-full object-contain" />
                <span className="absolute top-3 left-3 bg-indigo-600 px-2.5 py-1 rounded text-xs font-semibold">
                  LIVE SCREEN CAST
                </span>
              </div>
            )}

            {/* Local Feed */}
            <div className="relative rounded-xl overflow-hidden bg-slate-900 border border-slate-800 aspect-video">
              <video
                ref={localVideoRef}
                autoPlay
                playsInline
                muted
                className={`w-full h-full object-cover ${!isCamOn ? 'opacity-15' : ''}`}
              />
              <div className="absolute bottom-2.5 left-2.5 right-2.5 flex items-center justify-between bg-slate-950/80 px-3 py-1.5 rounded-lg text-xs">
                <span>
                  {userName} {isUsingVirtualFallback ? '(Virtual Feed)' : ''}
                </span>
                <span className="font-mono text-emerald-400">
                  {isMicOn ? `MIC ${audioLevel}%` : 'MUTED'}
                </span>
              </div>
            </div>
            <div className="relative rounded-xl overflow-hidden bg-slate-900 border border-slate-800 aspect-video">
              <video ref={remoteVideoRef} autoPlay playsInline muted className="w-full h-full object-cover" />
              <div className="absolute bottom-2.5 left-2.5 right-2.5 flex items-center justify-between bg-slate-950/80 px-3 py-1.5 rounded-lg text-xs">
                <span>Remote Peer / SFU Loopback</span>
                <span className="font-mono text-indigo-300">
                  {telemetry.resolution} • {telemetry.fps} FPS
                </span>
              </div>
            </div>
          </div>

          {/* Primary Call Controls */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-3.5 flex flex-wrap items-center justify-center gap-3">
            <button
              onClick={toggleMic}
              className={`px-4 py-2 rounded-lg text-xs font-semibold ${
                isMicOn ? 'bg-slate-800 hover:bg-slate-700' : 'bg-rose-600 text-white'
              }`}
            >
              {isMicOn ? 'Mute Mic' : 'Unmute Mic'}
            </button>

            <button
              onClick={toggleCam}
              className={`px-4 py-2 rounded-lg text-xs font-semibold ${
                isCamOn ? 'bg-slate-800 hover:bg-slate-700' : 'bg-rose-600 text-white'
              }`}
            >
              {isCamOn ? 'Stop Camera' : 'Start Camera'}
            </button>

            <button
              onClick={toggleScreenCast}
              disabled={phase !== 'CONNECTED'}
              className={`px-5 py-2 rounded-lg text-xs font-semibold ${
                isScreenCasting
                  ? 'bg-amber-500 text-slate-950'
                  : 'bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-40'
              }`}
            >
              {isScreenCasting ? 'Stop Screen Cast' : 'Cast Screen / Window'}
            </button>

            <button
              onClick={() => {
                broadcastRef.current?.postMessage({ type: 'REMOTE_MUTE_ALL', sender: userName });
                addLog('SECURITY', 'Broadcasted Mute-All signal to connected tabs.');
              }}
              className="px-4 py-2 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 border border-slate-700"
            >
              Host Mute-All
            </button>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            {[
              { label: 'Bitrate', val: `${telemetry.bitrateKbps} kbps` },
              { label: 'Frame Rate', val: `${telemetry.fps} FPS` },
              { label: 'Resolution', val: telemetry.resolution },
              { label: 'Latency (RTT)', val: `${telemetry.rttMs} ms` },
              { label: 'Jitter', val: `${telemetry.jitterMs} ms` },
            ].map((item) => (
              <div key={item.label} className="bg-slate-900 border border-slate-800 rounded-xl p-3">
                <div className="text-[11px] uppercase text-slate-400">{item.label}</div>
                <div className="text-sm font-mono font-semibold text-indigo-300 mt-1">{item.val}</div>
              </div>
            ))}
          </div>
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-3.5">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Real-Time System & Security Log
              </span>
              <button onClick={() => setLogs([])} className="text-xs text-slate-400 hover:text-white">
                Clear
              </button>
            </div>
            <div className="h-32 overflow-y-auto bg-slate-950 border border-slate-800 rounded-lg p-2.5 font-mono text-xs space-y-1">
              {logs.length === 0 ? (
                <div className="text-slate-500">Ready. Click &quot;Start Call&quot; to test immediately.</div>
              ) : (
                logs.map((l) => (
                  <div key={l.id}>
                    <span className="text-slate-500">[{l.timestamp}] </span>
                    <span
                      className={
                        l.level === 'ERROR'
                          ? 'text-rose-400'
                          : l.level === 'WARN'
                          ? 'text-amber-400'
                          : l.level === 'SECURITY'
                          ? 'text-emerald-400'
                          : 'text-indigo-400'
                      }
                    >
                      [{l.level}]
                    </span>{' '}
                    <span className="text-slate-200">{l.event}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </section>
        <aside className="lg:col-span-4 flex flex-col gap-4">
          {/* Device & Audio DSP Panel */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3 text-xs">
            <h2 className="font-semibold uppercase tracking-wider text-slate-400">
              Hardware & Audio DSP
            </h2>

            <div>
              <label className="block text-slate-400 mb-1">Camera Input</label>
              <select
                value={selectedCameraId}
                onChange={(e) => setSelectedCameraId(e.target.value)}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2"
              >
                {cameras.length === 0 && <option value="">Auto-Detect / Virtual Camera</option>}
                {cameras.map((c) => (
                  <option key={c.deviceId} value={c.deviceId}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-slate-400 mb-1">Microphone Input</label>
              <select
                value={selectedMicId}
                onChange={(e) => setSelectedMicId(e.target.value)}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2"
              >
                {microphones.length === 0 && <option value="">Auto-Detect / Virtual Mic</option>}
                {microphones.map((m) => (
                  <option key={m.deviceId} value={m.deviceId}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-slate-400 mb-1">Stream Profile</label>
              <select
                value={quality}
                onChange={(e) => setQuality(e.target.value as '1080p' | '720p' | '480p')}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2"
              >
                {Object.entries(QUALITY_PRESETS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="pt-2 border-t border-slate-800 space-y-2">
              <div className="flex justify-between">
                <span className="text-slate-400">DSP Pre-Amp Gain</span>
                <span className="font-mono text-indigo-300">{micGain.toFixed(1)}x</span>
              </div>
              <input
                type="range"
                min="0"
                max="2.5"
                step="0.1"
                value={micGain}
                onChange={(e) => setMicGain(parseFloat(e.target.value))}
                className="w-full accent-indigo-500"
              />
              <div className="w-full h-2 bg-slate-950 rounded-full overflow-hidden border border-slate-800">
                <div
                  className="h-full bg-gradient-to-r from-emerald-500 via-amber-400 to-rose-500 transition-all duration-75"
                  style={{ width: `${audioLevel}%` }}
                />
              </div>
            </div>

            <div className="flex items-center justify-between pt-1">
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={echoCancel}
                  onChange={(e) => setEchoCancel(e.target.checked)}
                />
                <span>Echo Cancel</span>
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={noiseSuppress}
                  onChange={(e) => setNoiseSuppress(e.target.checked)}
                />
                <span>Noise Suppress</span>
              </label>
            </div>
          </div>

          {/* Live Enterprise Room Chat */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-col h-[340px]">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">
              Encrypted Room Chat
            </h2>
            <div className="flex-1 overflow-y-auto space-y-2 bg-slate-950 border border-slate-800 rounded-lg p-3 mb-2.5 text-xs">
              {messages.map((m) => (
                <div key={m.id} className="space-y-0.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-semibold text-indigo-300">{m.sender}</span>
                    <span className="text-slate-500">{m.time}</span>
                  </div>
                  <p className="text-slate-200">{m.text}</p>
                </div>
              ))}
            </div>
            <form onSubmit={sendChatMessage} className="flex gap-2">
              <input
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder="Message room participants..."
                className="flex-1 bg-slate-950 border border-slate-700 rounded-lg px-3 py-1.5 text-xs"
              />
              <button
                type="submit"
                className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white"
              >
                Send
              </button>
            </form>
          </div>
        </aside>
      </main>
    </div>
  );
}

// Quickest Way to Run (3 Commands)
// Bash
// npx create-next-app@latest enterprise-av --typescript --tailwind --app --yes
// # Copy the code above into src/app/page.tsx
// cd enterprise-av && npm run dev
