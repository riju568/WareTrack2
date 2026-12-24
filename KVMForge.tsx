// Focus on utilizing KVM (hardware virtualization) and creating runtimes in isolation.
'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';

type JobStatus =
  | 'QUEUED'
  | 'STARTED'
  | 'COMPLETED'
  | 'TIMED_OUT'
  | 'OOM_KILLED'
  | 'FAILED';

type Language = 'node' | 'python';
type NetworkPolicy = 'deny-all' | 'allowlist-proxy';
type OutputTab = 'stdout' | 'stderr' | 'payload' | 'curl' | 'raw-json';

interface JobResult {
  jobId: string;
  status: JobStatus;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  bootMs?: number;
  truncated: boolean;
}

interface AuditEntry extends JobResult {
  language: Language;
  timeoutMs: number;
  memoryMb: number;
  networkPolicy: NetworkPolicy;
  submittedAt: string;
  code: string;
  codeSha256: string;
  mode: 'live' | 'mock';
  bootMs: number;
  warmHit: boolean;
}

const STORAGE_KEY = 'ephemeral_sandbox_audit_v3';

const DEFAULT_SNIPPETS: Record<Language, string> = {
  node: `const nums = [1, 2, 3, 4, 5];
const sum = nums.reduce((acc, n) => acc + n * n, 0);
console.log("Sum of squares:", sum);
console.log("Node version:", process.version);`,
  python: `import sys
nums = [1, 2, 3, 4, 5]
total = sum(n * n for n in nums)
print("Sum of squares:", total)
print("Python version:", sys.version.split()[0])`,
};

const TEST_PRESETS: Record<
  Language,
  Array<{ label: string; badge: string; code: string; timeoutMs: number; memoryMb: number }>
> = {
  node: [
    {
      label: 'Normal',
      badge: 'OK',
      code: DEFAULT_SNIPPETS.node,
      timeoutMs: 3000,
      memoryMb: 128,
    },
    {
      label: 'Infinite Loop',
      badge: 'TIMEOUT',
      code: `console.log("Starting busy loop...");\nwhile (true) {}`,
      timeoutMs: 1500,
      memoryMb: 128,
    },
    {
      label: 'Memory Spike',
      badge: 'OOM',
      code: `const chunks = [];\nwhile (true) {\n  chunks.push(Buffer.alloc(16 * 1024 * 1024, 1));\n}`,
      timeoutMs: 5000,
      memoryMb: 128,
    },
    {
      label: 'Output Flood',
      badge: 'TRUNC',
      code: `for (let i = 0; i < 5000; i++) console.log("line " + i + " " + "x".repeat(40));`,
      timeoutMs: 3000,
      memoryMb: 128,
    },
    {
      label: 'Egress Attempt',
      badge: 'NET',
      code: `fetch("https://example.com")\n  .then(r => console.log("Status:", r.status))\n  .catch(e => console.error("Blocked:", e.message));`,
      timeoutMs: 3000,
      memoryMb: 128,
    },
  ],
  python: [
    {
      label: 'Normal',
      badge: 'OK',
      code: DEFAULT_SNIPPETS.python,
      timeoutMs: 3000,
      memoryMb: 128,
    },
    {
      label: 'Infinite Loop',
      badge: 'TIMEOUT',
      code: `print("Starting busy loop...", flush=True)\nwhile True:\n    pass`,
      timeoutMs: 1500,
      memoryMb: 128,
    },
    {
      label: 'Memory Spike',
      badge: 'OOM',
      code: `chunks = []\nwhile True:\n    chunks.append(bytearray(16 * 1024 * 1024))`,
      timeoutMs: 5000,
      memoryMb: 128,
    },
    {
      label: 'Output Flood',
      badge: 'TRUNC',
      code: `for i in range(5000):\n    print(f"line {i} " + "x" * 40)`,
      timeoutMs: 3000,
      memoryMb: 128,
    },
    {
      label: 'Egress Attempt',
      badge: 'NET',
      code: `import urllib.request\ntry:\n    print(urllib.request.urlopen("https://example.com", timeout=2).status)\nexcept Exception as e:\n    print("Blocked:", e)`,
      timeoutMs: 3000,
      memoryMb: 128,
    },
  ],
};

function statusBadgeClasses(status: JobStatus): string {
  switch (status) {
    case 'COMPLETED':
      return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30';
    case 'TIMED_OUT':
      return 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30';
    case 'OOM_KILLED':
    case 'FAILED':
      return 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/30';
    default:
      return 'bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/30';
  }
}

function statusDotColor(status: JobStatus): string {
  switch (status) {
    case 'COMPLETED':
      return '#10b981';
    case 'TIMED_OUT':
      return '#f59e0b';
    case 'OOM_KILLED':
    case 'FAILED':
      return '#f43f5e';
    default:
      return '#64748b';
  }
}

async function computeSha256Hex(input: string): Promise<string> {
  if (typeof window !== 'undefined' && window.crypto?.subtle) {
    const data = new TextEncoder().encode(input);
    const hashBuffer = await window.crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return 'unavailable';
}

function csvEscape(val: string | number | boolean | null): string {
  const s = String(val ?? '');
  return `"${s.replace(/"/g, '""')}"`;
}

async function simulateSandboxRun(req: {
  language: Language;
  code: string;
  timeoutMs: number;
  memoryMb: number;
  networkPolicy: NetworkPolicy;
  warmPoolEnabled: boolean;
}): Promise<JobResult & { bootMs: number; warmHit: boolean }> {
  const jobId =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `sim-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

  const warmHit = req.warmPoolEnabled && Math.random() > 0.2;
  const bootMs = warmHit ? Math.round(12 + Math.random() * 18) : Math.round(140 + Math.random() * 110);
  const execDelay = Math.min(Math.max(120, Math.round(req.timeoutMs * 0.18)), 900);

  await new Promise((r) => setTimeout(r, Math.min(bootMs + execDelay, 900)));

  const lower = req.code.toLowerCase();

  if (lower.includes('while (true) {}') || lower.includes('while true:\n    pass')) {
    return {
      jobId,
      status: 'TIMED_OUT',
      stdout: 'Starting busy loop...\n',
      stderr: `[sandbox] Process killed with SIGKILL after ${req.timeoutMs}ms deadline.`,
      exitCode: 137,
      durationMs: req.timeoutMs,
      bootMs,
      warmHit,
      truncated: false,
    };
  }

  if (lower.includes('buffer.alloc') || lower.includes('bytearray')) {
    return {
      jobId,
      status: 'OOM_KILLED',
      stdout: '',
      stderr: `[sandbox] Cgroup memory limit (${req.memoryMb}MB) exceeded. Process terminated.`,
      exitCode: 137,
      durationMs: Math.round(execDelay * 0.85),
      bootMs,
      warmHit,
      truncated: false,
    };
  }

  if (lower.includes('5000')) {
    return {
      jobId,
      status: 'COMPLETED',
      stdout:
        Array.from({ length: 18 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n') +
        '\n... [truncated at 64 KB]',
      stderr: '',
      exitCode: 0,
      durationMs: execDelay,
      bootMs,
      warmHit,
      truncated: true,
    };
  }

  if (lower.includes('fetch(') || lower.includes('urllib')) {
    return {
      jobId,
      status: 'COMPLETED',
      stdout: req.networkPolicy === 'deny-all' ? '' : 'Status: 200\n',
      stderr:
        req.networkPolicy === 'deny-all'
          ? 'Blocked: Network unreachable (--network=none egress policy enforced).'
          : '',
      exitCode: 0,
      durationMs: execDelay,
      bootMs,
      warmHit,
      truncated: false,
    };
  }

  return {
    jobId,
    status: 'COMPLETED',
    stdout:
      req.language === 'node'
        ? 'Sum of squares: 55\nNode version: v22.14.0 (simulated)\n'
        : 'Sum of squares: 55\nPython version: 3.12.8 (simulated)\n',
    stderr: '',
    exitCode: 0,
    durationMs: execDelay,
    bootMs,
    warmHit,
    truncated: false,
  };
}

export default function SandboxDashboardPage() {
  const [darkMode, setDarkMode] = useState<boolean>(true);
  const [mockMode, setMockMode] = useState<boolean>(true);
  const [warmPoolEnabled, setWarmPoolEnabled] = useState<boolean>(true);
  const [language, setLanguage] = useState<Language>('node');
  const [networkPolicy, setNetworkPolicy] = useState<NetworkPolicy>('deny-all');
  const [code, setCode] = useState<string>(DEFAULT_SNIPPETS.node);
  const [timeoutMs, setTimeoutMs] = useState<number>(3000);
  const [memoryMb, setMemoryMb] = useState<number>(128);
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [suiteProgress, setSuiteProgress] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [latestEntry, setLatestEntry] = useState<AuditEntry | null>(null);
  const [baselineEntry, setBaselineEntry] = useState<AuditEntry | null>(null);
  const [activeTab, setActiveTab] = useState<OutputTab>('stdout');
  const [auditHistory, setAuditHistory] = useState<AuditEntry[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [runtimeFilter, setRuntimeFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({ line: 1, col: 1 });

  const gutterRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as AuditEntry[];
        if (Array.isArray(parsed)) {
          setAuditHistory(parsed);
          if (parsed.length > 0) setLatestEntry(parsed[0]);
        }
      }
    } catch {
      // Ignore malformed localStorage
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(auditHistory.slice(0, 100)));
    } catch {
      // Ignore quota errors
    }
  }, [auditHistory]);

  const metrics = useMemo(() => {
    const total = auditHistory.length;
    const completed = auditHistory.filter((j) => j.status === 'COMPLETED').length;
    const killed = auditHistory.filter(
      (j) => j.status === 'TIMED_OUT' || j.status === 'OOM_KILLED'
    ).length;
    const warmHits = auditHistory.filter((j) => j.warmHit).length;
    const durations = auditHistory.map((j) => j.durationMs).sort((a, b) => a - b);
    const avgDuration =
      total > 0 ? Math.round(durations.reduce((acc, d) => acc + d, 0) / total) : 0;
    const p95Duration =
      total > 0 ? durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))] : 0;
    const avgBootMs =
      total > 0
        ? Math.round(auditHistory.reduce((acc, j) => acc + (j.bootMs ?? 0), 0) / total)
        : 0;
    const successRate = total > 0 ? Math.round((completed / total) * 100) : 0;
    const warmHitRate = total > 0 ? Math.round((warmHits / total) * 100) : 0;

    return { total, completed, killed, avgDuration, p95Duration, avgBootMs, successRate, warmHitRate };
  }, [auditHistory]);

  const filteredHistory = useMemo(() => {
    return auditHistory.filter((item) => {
      const matchesStatus = statusFilter === 'ALL' || item.status === statusFilter;
      const matchesRuntime = runtimeFilter === 'ALL' || item.language === runtimeFilter;
      const q = searchQuery.trim().toLowerCase();
      const matchesQuery =
        !q ||
        item.jobId.toLowerCase().includes(q) ||
        item.codeSha256.toLowerCase().includes(q) ||
        item.code.toLowerCase().includes(q);
      return matchesStatus && matchesRuntime && matchesQuery;
    });
  }, [auditHistory, statusFilter, runtimeFilter, searchQuery]);

  const sparklinePoints = useMemo(() => {
    const recent = auditHistory.slice(0, 24).reverse();
    if (recent.length === 0) return { points: [], max: 1000 };
    const max = Math.max(500, ...recent.map((r) => r.durationMs));
    const width = 320;
    const height = 56;
    const step = recent.length > 1 ? width / (recent.length - 1) : width / 2;
    const points = recent.map((r, i) => ({
      x: recent.length > 1 ? i * step : width / 2,
      y: height - Math.max(6, Math.round((r.durationMs / max) * (height - 12))),
      entry: r,
    }));
    return { points, max };
  }, [auditHistory]);

  const codeByteSize = useMemo(() => new TextEncoder().encode(code).length, [code]);
  const lineCount = useMemo(() => Math.max(1, code.split('\n').length), [code]);

  const curlSnippet = useMemo(() => {
    const payload = JSON.stringify({
      language,
      code,
      timeoutMs,
      memoryMb,
      networkPolicy,
    });
    const escaped = payload.replace(/'/g, `'\\''`);
    return `curl -X POST http://localhost:3000/api/jobs \\\n  -H "Content-Type: application/json" \\\n  -d '${escaped}'`;
  }, [language, code, timeoutMs, memoryMb, networkPolicy]);

  function handleLanguageChange(nextLang: Language) {
    setLanguage(nextLang);
    if (code === DEFAULT_SNIPPETS[language] || code.trim() === '') {
      setCode(DEFAULT_SNIPPETS[nextLang]);
    }
  }

  function applyPreset(preset: { code: string; timeoutMs: number; memoryMb: number }) {
    setCode(preset.code);
    setTimeoutMs(preset.timeoutMs);
    setMemoryMb(preset.memoryMb);
  }

  function updateCursor(target: HTMLTextAreaElement) {
    const before = target.value.slice(0, target.selectionStart);
    const lines = before.split('\n');
    setCursorPos({ line: lines.length, col: lines[lines.length - 1].length + 1 });
  }

  async function runSingleJob(params: {
    language: Language;
    code: string;
    timeoutMs: number;
    memoryMb: number;
    networkPolicy: NetworkPolicy;
  }): Promise<AuditEntry | null> {
    const bytes = new TextEncoder().encode(params.code).length;
    if (bytes > 32 * 1024) {
      setErrorMsg('Payload exceeds the 32 KB sandbox limit.');
      return null;
    }

    const codeSha256 = await computeSha256Hex(params.code);
    let result: JobResult & { bootMs?: number; warmHit?: boolean };

    if (mockMode) {
      result = await simulateSandboxRun({
        ...params,
        warmPoolEnabled,
      });
    } else {
      const res = await fetch('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });

      const data = await res.json();
      if (!res.ok) {
        setErrorMsg(data.error || 'Job submission failed.');
        return null;
      }
      result = data as JobResult;
    }

    const entry: AuditEntry = {
      ...result,
      bootMs: result.bootMs ?? 0,
      warmHit: result.warmHit ?? false,
      language: params.language,
      timeoutMs: params.timeoutMs,
      memoryMb: params.memoryMb,
      networkPolicy: params.networkPolicy,
      submittedAt: new Date().toLocaleTimeString(),
      code: params.code,
      codeSha256,
      mode: mockMode ? 'mock' : 'live',
    };

    setLatestEntry(entry);
    setActiveTab(entry.stderr && !entry.stdout ? 'stderr' : 'stdout');
    setAuditHistory((prev) => [entry, ...prev].slice(0, 100));
    return entry;
  }

  async function executeJob() {
    if (isRunning) return;
    setErrorMsg(null);
    setIsRunning(true);
    try {
      await runSingleJob({ language, code, timeoutMs, memoryMb, networkPolicy });
    } catch {
      setErrorMsg(
        mockMode
          ? 'Local simulator failed unexpectedly.'
          : 'Network error while contacting /api/jobs. Try toggling Demo Mode.'
      );
    } finally {
      setIsRunning(false);
    }
  }

  async function runFullChaosSuite() {
    if (isRunning) return;
    setErrorMsg(null);
    setIsRunning(true);
    const presets = TEST_PRESETS[language];

    try {
      for (let i = 0; i < presets.length; i++) {
        const p = presets[i];
        setSuiteProgress(`Running ${i + 1}/${presets.length}: ${p.label}...`);
        await runSingleJob({
          language,
          code: p.code,
          timeoutMs: p.timeoutMs,
          memoryMb: p.memoryMb,
          networkPolicy,
        });
      }
    } catch {
      setErrorMsg('Chaos suite stopped due to a network or simulator error.');
    } finally {
      setSuiteProgress(null);
      setIsRunning(false);
    }
  }

  function handleFormSubmit(e: React.FormEvent) {
    e.preventDefault();
    void executeJob();
  }

  function handleEditorKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void executeJob();
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      const target = e.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const next = code.slice(0, start) + '  ' + code.slice(end);
      setCode(next);
      requestAnimationFrame(() => {
        target.selectionStart = target.selectionEnd = start + 2;
        updateCursor(target);
      });
    }
  }

  async function handleCopy(label: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(label);
      setTimeout(() => setCopiedField(null), 1500);
    } catch {
      // Clipboard may be unavailable
    }
  }

  function handleDownload(filename: string, content: string, mime: string) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  function handleExportJson() {
    handleDownload(
      `sandbox-audit-${new Date().toISOString().slice(0, 19)}.json`,
      JSON.stringify(auditHistory, null, 2),
      'application/json'
    );
  }

  function handleExportCsv() {
    const headers = [
      'jobId',
      'submittedAt',
      'mode',
      'language',
      'networkPolicy',
      'timeoutMs',
      'memoryMb',
      'status',
      'bootMs',
      'warmHit',
      'durationMs',
      'exitCode',
      'truncated',
      'codeSha256',
    ];
    const rows = auditHistory.map((e) =>
      [
        e.jobId,
        e.submittedAt,
        e.mode,
        e.language,
        e.networkPolicy,
        e.timeoutMs,
        e.memoryMb,
        e.status,
        e.bootMs,
        e.warmHit,
        e.durationMs,
        e.exitCode,
        e.truncated,
        e.codeSha256,
      ]
        .map(csvEscape)
        .join(',')
    );
    handleDownload(
      `sandbox-audit-${new Date().toISOString().slice(0, 19)}.csv`,
      [headers.join(','), ...rows].join('\n'),
      'text/csv;charset=utf-8'
    );
  }

  function handleLoadFromHistory(entry: AuditEntry) {
    setLanguage(entry.language);
    setNetworkPolicy(entry.networkPolicy);
    setTimeoutMs(entry.timeoutMs);
    setMemoryMb(entry.memoryMb);
    setCode(entry.code);
    setLatestEntry(entry);
  }

  const durationDelta =
    latestEntry && baselineEntry ? latestEntry.durationMs - baselineEntry.durationMs : null;
  const bootDelta =
    latestEntry && baselineEntry ? latestEntry.bootMs - baselineEntry.bootMs : null;

  return (
    <div className={darkMode ? 'dark' : ''}>
      <main className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 p-4 sm:p-6 transition-colors">
        <div className="max-w-7xl mx-auto space-y-5">
          {/* Header */}
          <header className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-4">
            <div>
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="text-xl sm:text-2xl font-bold tracking-tight">
                  Ephemeral MicroVM / Sandbox Control Plane
                </h1>
                <span
                  className={`text-[11px] font-semibold px-2 py-0.5 rounded-full border ${
                    mockMode
                      ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-500/30'
                      : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
                  }`}
                >
                  {mockMode ? 'DEMO SIMULATOR' : 'LIVE /api/jobs'}
                </span>
              </div>
              <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400 mt-1">
                Isolated execution with hard deadlines, memory caps, egress policies, warm-pool
                telemetry, SHA-256 digests, and chaos suite testing.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {mockMode && (
                <button
                  type="button"
                  onClick={() => setWarmPoolEnabled((w) => !w)}
                  className="text-xs px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 transition"
                >
                  Warm Pool: {warmPoolEnabled ? 'ON' : 'OFF'}
                </button>
              )}
              <button
                type="button"
                onClick={() => setMockMode((m) => !m)}
                className="text-xs px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 transition"
              >
                Switch to {mockMode ? 'Live API' : 'Demo Mode'}
              </button>
              <button
                type="button"
                onClick={() => setDarkMode((d) => !d)}
                className="text-xs px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 transition"
              >
                {darkMode ? 'Light Theme' : 'Dark Theme'}
              </button>
            </div>
          </header>

          {/* Metrics & Latency Sparkline */}
          <section className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-7 gap-3">
            <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5">
              <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                Total Runs
              </span>
              <span className="text-2xl font-bold font-mono">{metrics.total}</span>
            </div>
            <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5">
              <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                Success Rate
              </span>
              <span className="text-2xl font-bold font-mono text-emerald-600 dark:text-emerald-400">
                {metrics.successRate}%
              </span>
            </div>
            <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5">
              <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                Avg / p95
              </span>
              <span className="text-base font-bold font-mono">
                {metrics.avgDuration}/{metrics.p95Duration}ms
              </span>
            </div>
            <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5">
              <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                Avg Boot / Hit
              </span>
              <span className="text-base font-bold font-mono text-indigo-600 dark:text-indigo-400">
                {metrics.avgBootMs}ms ({metrics.warmHitRate}%)
              </span>
            </div>
            <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5">
              <span className="text-[11px] text-slate-500 dark:text-slate-400 block">Killed</span>
              <span className="text-2xl font-bold font-mono text-amber-600 dark:text-amber-400">
                {metrics.killed}
              </span>
            </div>

            <div className="col-span-2 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3 flex flex-col justify-between">
              <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                <span>Execution Latency (last 24)</span>
                <span className="font-mono">max {sparklinePoints.max} ms</span>
              </div>
              {sparklinePoints.points.length === 0 ? (
                <div className="text-xs text-slate-400 py-3 text-center">No telemetry yet</div>
              ) : (
                <svg viewBox="0 0 320 56" className="w-full h-14 overflow-visible">
                  {sparklinePoints.points.length > 1 && (
                    <polyline
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      className="text-slate-400 dark:text-slate-600"
                      points={sparklinePoints.points.map((p) => `${p.x},${p.y}`).join(' ')}
                    />
                  )}
                  {sparklinePoints.points.map((p) => (
                    <circle
                      key={p.entry.jobId}
                      cx={p.x}
                      cy={p.y}
                      r={3.5}
                      fill={statusDotColor(p.entry.status)}
                    >
                      <title>
                        {p.entry.status} • {p.entry.durationMs}ms ({p.entry.language})
                      </title>
                    </circle>
                  ))}
                </svg>
              )}
            </div>
          </section>

          {/* Main Workspace */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {/* Editor & Controls */}
            <form
              onSubmit={handleFormSubmit}
              className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-5 space-y-4"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="language"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1"
                  >
                    Runtime Image
                  </label>
                  <select
                    id="language"
                    value={language}
                    onChange={(e) => handleLanguageChange(e.target.value as Language)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-sm"
                  >
                    <option value="node">Node.js (node:22-alpine)</option>
                    <option value="python">Python (python:3.12-alpine)</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="network"
                    className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1"
                  >
                    Egress Policy
                  </label>
                  <select
                    id="network"
                    value={networkPolicy}
                    onChange={(e) => setNetworkPolicy(e.target.value as NetworkPolicy)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-sm"
                  >
                    <option value="deny-all">Deny All (--network=none)</option>
                    <option value="allowlist-proxy">Allowlist Proxy</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <div className="flex justify-between text-xs font-medium mb-1">
                    <label htmlFor="timeout">Wall-Clock Timeout</label>
                    <span className="font-mono">{timeoutMs} ms</span>
                  </div>
                  <input
                    id="timeout"
                    type="range"
                    min={500}
                    max={10000}
                    step={500}
                    value={timeoutMs}
                    onChange={(e) => setTimeoutMs(Number(e.target.value))}
                    className="w-full accent-indigo-500"
                  />
                </div>

                <div>
                  <div className="flex justify-between text-xs font-medium mb-1">
                    <label htmlFor="memory">Memory Cap (cgroup)</label>
                    <span className="font-mono">{memoryMb} MB</span>
                  </div>
                  <input
                    id="memory"
                    type="range"
                    min={64}
                    max={512}
                    step={64}
                    value={memoryMb}
                    onChange={(e) => setMemoryMb(Number(e.target.value))}
                    className="w-full accent-indigo-500"
                  />
                </div>
              </div>

              {/* Chaos / Test Presets */}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs font-medium text-slate-500 dark:text-slate-400 mr-1">
                  Presets:
                </span>
                {TEST_PRESETS[language].map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => applyPreset(preset)}
                    className="text-xs px-2 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 transition flex items-center gap-1"
                  >
                    <span>{preset.label}</span>
                    <span className="text-[10px] font-mono opacity-60">{preset.badge}</span>
                  </button>
                ))}
              </div>

              {/* Line-Numbered Editor */}
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label htmlFor="code" className="text-sm font-medium">
                    Untrusted Code Payload
                  </label>
                  <span
                    className={`text-xs font-mono ${
                      codeByteSize > 32 * 1024 ? 'text-rose-500 font-semibold' : 'text-slate-500'
                    }`}
                  >
                    {codeByteSize} / 32768 B
                  </span>
                </div>
                <div className="flex rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-950 overflow-hidden focus-within:ring-2 focus-within:ring-indigo-500">
                  <div
                    ref={gutterRef}
                    aria-hidden="true"
                    className="select-none bg-slate-900 text-slate-500 font-mono text-xs sm:text-sm py-3 px-2.5 text-right overflow-hidden border-r border-slate-800 leading-5 sm:leading-6"
                  >
                    {Array.from({ length: lineCount }, (_, i) => (
                      <div key={i + 1}>{i + 1}</div>
                    ))}
                  </div>
                  <textarea
                    id="code"
                    rows={12}
                    value={code}
                    onChange={(e) => {
                      setCode(e.target.value);
                      updateCursor(e.target);
                    }}
                    onClick={(e) => updateCursor(e.currentTarget)}
                    onKeyUp={(e) => updateCursor(e.currentTarget)}
                    onKeyDown={handleEditorKeyDown}
                    onScroll={(e) => {
                      if (gutterRef.current) {
                        gutterRef.current.scrollTop = e.currentTarget.scrollTop;
                      }
                    }}
                    spellCheck={false}
                    className="flex-1 bg-transparent text-slate-100 font-mono text-xs sm:text-sm p-3 focus:outline-none leading-5 sm:leading-6 resize-y"
                  />
                </div>
                <div className="flex justify-between text-[11px] text-slate-500 mt-1 font-mono">
                  <span>
                    Ln {cursorPos.line}, Col {cursorPos.col} • Tab = 2 spaces
                  </span>
                  <span>Ctrl/Cmd + Enter to execute</span>
                </div>
              </div>

              {errorMsg && (
                <div className="rounded-lg bg-rose-500/10 border border-rose-500/30 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
                  {errorMsg}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <button
                  type="submit"
                  disabled={isRunning}
                  className="sm:col-span-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white py-2.5 px-4 text-sm font-medium disabled:opacity-50 transition cursor-pointer"
                >
                  {suiteProgress
                    ? suiteProgress
                    : isRunning
                    ? mockMode
                      ? 'Simulating Sandbox...'
                      : 'Executing in Container...'
                    : 'Run Sandboxed Job'}
                </button>
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => void runFullChaosSuite()}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 py-2.5 px-3 text-xs font-medium disabled:opacity-50 transition cursor-pointer"
                >
                  Run Chaos Suite ({TEST_PRESETS[language].length})
                </button>
              </div>
            </form>

            {/* Execution Output & Baseline Compare */}
            <section className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-5 flex flex-col space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-base font-semibold">Execution Inspector</h2>
                <div className="flex items-center gap-2">
                  {latestEntry && (
                    <button
                      type="button"
                      onClick={() =>
                        setBaselineEntry((prev) =>
                          prev?.jobId === latestEntry.jobId ? null : latestEntry
                        )
                      }
                      className="text-xs px-2 py-1 rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      {baselineEntry?.jobId === latestEntry.jobId
                        ? 'Unpin Baseline'
                        : 'Pin as Baseline'}
                    </button>
                  )}
                  {latestEntry && (
                    <span
                      className={`text-xs font-semibold px-2.5 py-0.5 rounded-full border ${statusBadgeClasses(
                        latestEntry.status
                      )}`}
                    >
                      {latestEntry.status}
                    </span>
                  )}
                </div>
              </div>

              {baselineEntry && latestEntry && baselineEntry.jobId !== latestEntry.jobId && (
                <div className="rounded-lg border border-indigo-500/30 bg-indigo-500/5 px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-indigo-700 dark:text-indigo-300">
                    Comparing vs Baseline {baselineEntry.jobId.slice(0, 8)}… ({baselineEntry.status})
                  </span>
                  <div className="font-mono flex gap-3">
                    <span>
                      Exec:{' '}
                      <strong
                        className={
                          (durationDelta ?? 0) > 0 ? 'text-amber-500' : 'text-emerald-500'
                        }
                      >
                        {(durationDelta ?? 0) > 0 ? '+' : ''}
                        {durationDelta}ms
                      </strong>
                    </span>
                    <span>
                      Boot:{' '}
                      <strong
                        className={(bootDelta ?? 0) > 0 ? 'text-amber-500' : 'text-emerald-500'}
                      >
                        {(bootDelta ?? 0) > 0 ? '+' : ''}
                        {bootDelta}ms
                      </strong>
                    </span>
                  </div>
                </div>
              )}

              {!latestEntry ? (
                <div className="flex-1 flex items-center justify-center text-sm text-slate-500 py-20 text-center">
                  Submit a job or run the chaos suite to inspect stdout, stderr, boot latency,
                  cURL command, and SHA-256 digest.
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs bg-slate-50 dark:bg-slate-950 p-3 rounded-lg border border-slate-200 dark:border-slate-800">
                    <div>
                      <span className="text-slate-500 block">Job ID</span>
                      <span className="font-mono font-semibold">
                        {latestEntry.jobId.slice(0, 8)}…
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">Boot</span>
                      <span className="font-mono font-semibold">
                        {latestEntry.bootMs}ms {latestEntry.warmHit ? '(warm)' : '(cold)'}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">Duration</span>
                      <span className="font-mono font-semibold">{latestEntry.durationMs} ms</span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">Exit Code</span>
                      <span className="font-mono font-semibold">
                        {latestEntry.exitCode ?? 'null'}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">Truncated</span>
                      <span className="font-mono font-semibold">
                        {latestEntry.truncated ? 'Yes (64KB)' : 'No'}
                      </span>
                    </div>
                  </div>

                  {/* Output Tabs */}
                  <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800">
                    <div className="flex flex-wrap gap-1">
                      {(['stdout', 'stderr', 'payload', 'curl', 'raw-json'] as OutputTab[]).map(
                        (tab) => (
                          <button
                            key={tab}
                            type="button"
                            onClick={() => setActiveTab(tab)}
                            className={`text-xs font-medium px-2.5 py-2 border-b-2 transition ${
                              activeTab === tab
                                ? 'border-indigo-500 text-indigo-600 dark:text-indigo-400'
                                : 'border-transparent text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
                            }`}
                          >
                            {tab}
                          </button>
                        )
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        const content =
                          activeTab === 'stdout'
                            ? latestEntry.stdout
                            : activeTab === 'stderr'
                            ? latestEntry.stderr
                            : activeTab === 'payload'
                            ? latestEntry.code
                            : activeTab === 'curl'
                            ? curlSnippet
                            : JSON.stringify(latestEntry, null, 2);
                        void handleCopy(activeTab, content);
                      }}
                      className="text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 pb-1"
                    >
                      {copiedField === activeTab ? 'Copied!' : 'Copy'}
                    </button>
                  </div>

                  <pre className="flex-1 rounded-lg bg-slate-950 font-mono text-xs p-3 overflow-auto max-h-72 min-h-48 text-slate-100">
                    {activeTab === 'stdout' && (
                      <span className="text-emerald-300">
                        {latestEntry.stdout || '(empty stdout)'}
                      </span>
                    )}
                    {activeTab === 'stderr' && (
                      <span className="text-rose-300">
                        {latestEntry.stderr || '(empty stderr)'}
                      </span>
                    )}
                    {activeTab === 'payload' && latestEntry.code}
                    {activeTab === 'curl' && <span className="text-sky-300">{curlSnippet}</span>}
                    {activeTab === 'raw-json' && JSON.stringify(latestEntry, null, 2)}
                  </pre>

                  <div className="text-[11px] font-mono text-slate-500 truncate">
                    SHA-256: {latestEntry.codeSha256}
                  </div>
                </>
              )}
            </section>
          </div>

          {/* Audit Log */}
          <section className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-5 space-y-4">
            <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
              <h2 className="text-base font-semibold">
                Persistent Execution Audit Log ({filteredHistory.length})
              </h2>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  placeholder="Search ID, hash, or code..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1 text-xs"
                />
                <select
                  value={runtimeFilter}
                  onChange={(e) => setRuntimeFilter(e.target.value)}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1 text-xs"
                >
                  <option value="ALL">All Runtimes</option>
                  <option value="node">Node.js</option>
                  <option value="python">Python</option>
                </select>
                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1 text-xs"
                >
                  <option value="ALL">All Statuses</option>
                  <option value="COMPLETED">COMPLETED</option>
                  <option value="TIMED_OUT">TIMED_OUT</option>
                  <option value="OOM_KILLED">OOM_KILLED</option>
                  <option value="FAILED">FAILED</option>
                </select>
                <button
                  type="button"
                  disabled={auditHistory.length === 0}
                  onClick={handleExportJson}
                  className="text-xs px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                >
                  JSON
                </button>
                <button
                  type="button"
                  disabled={auditHistory.length === 0}
                  onClick={handleExportCsv}
                  className="text-xs px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                >
                  CSV
                </button>
                <button
                  type="button"
                  disabled={auditHistory.length === 0}
                  onClick={() => {
                    setAuditHistory([]);
                    setLatestEntry(null);
                    setBaselineEntry(null);
                  }}
                  className="text-xs px-2.5 py-1 rounded-lg border border-rose-500/30 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 disabled:opacity-50"
                >
                  Clear
                </button>
              </div>
            </div>

            {filteredHistory.length === 0 ? (
              <p className="text-sm text-slate-500">No matching executions recorded.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-sm">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-xs text-slate-500 uppercase">
                      <th className="py-2 pr-4">Time</th>
                      <th className="py-2 pr-4">Job ID</th>
                      <th className="py-2 pr-4">Mode</th>
                      <th className="py-2 pr-4">Runtime</th>
                      <th className="py-2 pr-4">Boot</th>
                      <th className="py-2 pr-4">Limits</th>
                      <th className="py-2 pr-4">Status</th>
                      <th className="py-2 pr-4">Duration</th>
                      <th className="py-2">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                    {filteredHistory.map((item) => (
                      <tr
                        key={item.jobId}
                        className={
                          latestEntry?.jobId === item.jobId
                            ? 'bg-indigo-500/5'
                            : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                        }
                      >
                        <td className="py-2.5 pr-4 font-mono text-xs text-slate-500">
                          {item.submittedAt}
                        </td>
                        <td className="py-2.5 pr-4 font-mono text-xs">{item.jobId.slice(0, 8)}…</td>
                        <td className="py-2.5 pr-4 text-xs uppercase text-slate-500">
                          {item.mode}
                        </td>
                        <td className="py-2.5 pr-4 text-xs">{item.language}</td>
                        <td className="py-2.5 pr-4 font-mono text-xs text-slate-500">
                          {item.bootMs}ms {item.warmHit ? '⚡' : ''}
                        </td>
                        <td className="py-2.5 pr-4 font-mono text-xs text-slate-500">
                          {item.timeoutMs}ms / {item.memoryMb}MB
                        </td>
                        <td className="py-2.5 pr-4">
                          <span
                            className={`text-xs font-medium px-2 py-0.5 rounded-full border ${statusBadgeClasses(
                              item.status
                            )}`}
                          >
                            {item.status}
                          </span>
                        </td>
                        <td className="py-2.5 pr-4 font-mono text-xs">{item.durationMs} ms</td>
                        <td className="py-2.5 flex items-center gap-3 text-xs">
                          <button
                            type="button"
                            onClick={() => setLatestEntry(item)}
                            className="font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
                          >
                            Inspect
                          </button>
                          <button
                            type="button"
                            onClick={() => handleLoadFromHistory(item)}
                            className="text-slate-600 dark:text-slate-400 hover:underline"
                          >
                            Reload
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
