'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Sparkles,
  RotateCcw,
  Volume2,
  VolumeX,
  Trophy,
  Flame,
  Hammer,
  Shuffle,
  ArrowRight,
  Star,
  Heart,
  Coins,
  Crown,
  Map as MapIcon,
  Zap,
  ArrowLeftRight,
  Lock,
  Cherry,
  Plus,
  CheckCircle2,
  ShieldAlert,
} from 'lucide-react';
type CandyColor = 'red' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple';
type SpecialType = 'none' | 'striped-h' | 'striped-v' | 'wrapped' | 'color-bomb';
type BlockerType = 'none' | 'chocolate' | 'void';
type ObjectiveType = 'jelly' | 'ingredients' | 'chocolate' | 'score';

interface Tile {
  id: string;
  color: CandyColor;
  special: SpecialType;
  isIngredient?: boolean;
  isLocked?: boolean; // Licorice cage
  isMatched?: boolean;
  isNew?: boolean;
}

interface CellMeta {
  jellyLayers: number; // 0, 1, or 2 (double frost)
  blocker: BlockerType;
  isExit?: boolean; // Ingredient drop exit on bottom row
}

interface LevelObjective {
  type: ObjectiveType;
  label: string;
  target: number;
}

interface LevelConfig {
  id: number;
  name: string;
  subtitle: string;
  moves: number;
  targetScore: number;
  objectives: LevelObjective[];
  layout: {
    jelly1?: [number, number][];
    jelly2?: [number, number][];
    chocolate?: [number, number][];
    locks?: [number, number][];
    voids?: [number, number][];
    ingredients?: number;
  };
}

interface PlayerProfile {
  unlockedLevel: number;
  stars: Record<number, number>;
  highScores: Record<number, number>;
  gold: number;
  lives: number;
  winStreak: number;
  boosters: {
    hammer: number;
    freeSwitch: number;
    colorBomb: number;
    shuffle: number;
  };
}

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  color: string;
  alpha: number;
  life: number;
  maxLife: number;
}

interface LaserBeam {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  alpha: number;
  width: number;
}

interface FloatingText {
  id: string;
  r: number;
  c: number;
  text: string;
  sub?: string;
}

const ROWS = 8;
const COLS = 8;
const COLORS: CandyColor[] = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'];

const HEX_COLORS: Record<CandyColor, string> = {
  red: '#f43f5e',
  orange: '#f97316',
  yellow: '#eab308',
  green: '#10b981',
  blue: '#3b82f6',
  purple: '#a855f7',
};

const CANDY_THEME: Record<
  CandyColor,
  { gradient: string; border: string; glow: string; shape: string; shine: string }
> = {
  red: {
    gradient: 'from-rose-300 via-red-500 to-red-800',
    border: 'border-rose-200/70',
    glow: 'shadow-[0_4px_12px_rgba(244,63,94,0.55)]',
    shape: 'rounded-full',
    shine: 'bg-rose-100/60',
  },
  orange: {
    gradient: 'from-amber-200 via-orange-500 to-orange-800',
    border: 'border-amber-200/70',
    glow: 'shadow-[0_4px_12px_rgba(249,115,22,0.55)]',
    shape: 'rounded-2xl rotate-6',
    shine: 'bg-amber-100/60',
  },
  yellow: {
    gradient: 'from-yellow-100 via-yellow-400 to-amber-600',
    border: 'border-yellow-100/80',
    glow: 'shadow-[0_4px_12px_rgba(234,179,8,0.55)]',
    shape: 'rounded-[42%]',
    shine: 'bg-white/70',
  },
  green: {
    gradient: 'from-emerald-200 via-emerald-500 to-teal-800',
    border: 'border-emerald-200/70',
    glow: 'shadow-[0_4px_12px_rgba(16,185,129,0.55)]',
    shape: 'rounded-xl',
    shine: 'bg-emerald-100/60',
  },
  blue: {
    gradient: 'from-sky-200 via-blue-500 to-indigo-800',
    border: 'border-sky-200/70',
    glow: 'shadow-[0_4px_12px_rgba(59,130,246,0.55)]',
    shape: 'rounded-full',
    shine: 'bg-sky-100/60',
  },
  purple: {
    gradient: 'from-fuchsia-200 via-purple-500 to-violet-900',
    border: 'border-fuchsia-200/70',
    glow: 'shadow-[0_4px_12px_rgba(168,85,247,0.55)]',
    shape: 'rounded-2xl -rotate-6',
    shine: 'bg-fuchsia-100/60',
  },
};

const CAMPAIGN_LEVELS: LevelConfig[] = [
  {
    id: 1,
    name: 'Sugar Meadow',
    subtitle: 'Clear the crystal jelly tiles',
    moves: 20,
    targetScore: 2800,
    objectives: [{ type: 'jelly', label: 'Clear Jelly', target: 16 }],
    layout: {
      jelly1: [
        [2, 2], [2, 3], [2, 4], [2, 5],
        [3, 2], [3, 3], [3, 4], [3, 5],
        [4, 2], [4, 3], [4, 4], [4, 5],
        [5, 2], [5, 3], [5, 4], [5, 5],
      ],
    },
  },
  {
    id: 2,
    name: 'Cherry Orchard',
    subtitle: 'Drop all cherries to the bottom exits',
    moves: 22,
    targetScore: 4200,
    objectives: [{ type: 'ingredients', label: 'Drop Cherries', target: 3 }],
    layout: {
      ingredients: 3,
      locks: [[5, 2], [5, 5], [6, 3], [6, 4]],
    },
  },
  {
    id: 3,
    name: 'Fudge Fortress',
    subtitle: 'Smash spreading dark chocolate & double frost',
    moves: 24,
    targetScore: 6500,
    objectives: [
      { type: 'jelly', label: 'Clear Frost', target: 20 },
      { type: 'chocolate', label: 'Clear Chocolate', target: 8 },
    ],
    layout: {
      jelly2: [[3, 3], [3, 4], [4, 3], [4, 4]],
      jelly1: [
        [2, 2], [2, 3], [2, 4], [2, 5],
        [3, 2], [3, 5], [4, 2], [4, 5],
        [5, 2], [5, 3], [5, 4], [5, 5],
      ],
      chocolate: [[1, 1], [1, 6], [6, 1], [6, 6], [0, 3], [0, 4], [7, 3], [7, 4]],
    },
  },
  {
    id: 4,
    name: 'Diamond Spire',
    subtitle: 'Master the hourglass board & cages',
    moves: 26,
    targetScore: 9500,
    objectives: [
      { type: 'jelly', label: 'Clear Frost', target: 28 },
      { type: 'ingredients', label: 'Drop Cherries', target: 2 },
    ],
    layout: {
      voids: [[0, 0], [0, 7], [7, 0], [7, 7], [3, 0], [4, 0], [3, 7], [4, 7]],
      jelly2: [[2, 3], [2, 4], [3, 2], [3, 3], [3, 4], [3, 5], [4, 2], [4, 3], [4, 4], [4, 5]],
      jelly1: [[1, 2], [1, 3], [1, 4], [1, 5], [5, 2], [5, 3], [5, 4], [5, 5]],
      locks: [[4, 1], [4, 6], [5, 3], [5, 4]],
      ingredients: 2,
    },
  },
  {
    id: 5,
    name: 'Royal Sugar Citadel',
    subtitle: 'Grand Finale: Frost, Chocolate & Cherries',
    moves: 28,
    targetScore: 14000,
    objectives: [
      { type: 'jelly', label: 'Clear Frost', target: 32 },
      { type: 'chocolate', label: 'Clear Chocolate', target: 6 },
      { type: 'ingredients', label: 'Drop Cherries', target: 2 },
    ],
    layout: {
      jelly2: [
        [2, 2], [2, 3], [2, 4], [2, 5],
        [3, 2], [3, 3], [3, 4], [3, 5],
        [4, 2], [4, 3], [4, 4], [4, 5],
      ],
      jelly1: [[1, 2], [1, 5], [5, 2], [5, 3], [5, 4], [5, 5], [6, 3], [6, 4]],
      chocolate: [[3, 0], [4, 0], [3, 7], [4, 7], [6, 1], [6, 6]],
      locks: [[5, 3], [5, 4]],
      ingredients: 2,
    },
  },
];

const DEFAULT_PROFILE: PlayerProfile = {
  unlockedLevel: 1,
  stars: {},
  highScores: {},
  gold: 250,
  lives: 5,
  winStreak: 0,
  boosters: {
    hammer: 3,
    freeSwitch: 2,
    colorBomb: 1,
    shuffle: 2,
  },
};
class ArcadeAudio {
  private ctx: AudioContext | null = null;
  public muted = false;

  private ensureCtx() {
    if (!this.ctx && typeof window !== 'undefined') {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new Ctx();
    }
    if (this.ctx?.state === 'suspended') this.ctx.resume();
  }

  private tone(freq: number, endFreq: number, duration: number, type: OscillatorType, vol: number, delay = 0) {
    if (this.muted) return;
    this.ensureCtx();
    if (!this.ctx) return;
    const t = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), t + duration);
    gain.gain.setValueAtTime(vol, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + duration);
    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(t);
    osc.stop(t + duration + 0.01);
  }

  swap() {
    this.tone(310, 560, 0.09, 'sine', 0.12);
  }

  invalid() {
    this.tone(180, 110, 0.16, 'sawtooth', 0.12);
  }

  match(combo: number, specialCreated: boolean) {
    const semitone = Math.min(combo * 2, 18);
    const root = 440 * Math.pow(1.059463, semitone);
    this.tone(root, root * 1.5, 0.18, 'sine', 0.16);
    if (specialCreated) {
      this.tone(root * 1.25, root * 2, 0.24, 'triangle', 0.14, 0.05);
    }
  }

  blast() {
    this.tone(680, 95, 0.34, 'sawtooth', 0.2);
    this.tone(220, 55, 0.38, 'triangle', 0.22);
  }

  ingredientDrop() {
    this.tone(523.25, 783.99, 0.14, 'triangle', 0.18, 0);
    this.tone(783.99, 1046.5, 0.22, 'triangle', 0.18, 0.1);
  }

  victory() {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((n, idx) => this.tone(n, n * 1.02, 0.25, 'triangle', 0.18, idx * 0.11));
  }
}

const audio = new ArcadeAudio();
const uid = () => Math.random().toString(36).slice(2, 10);
const randColor = (): CandyColor => COLORS[Math.floor(Math.random() * COLORS.length)];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function buildLevelState(cfg: LevelConfig, winStreak: number) {
  const meta: CellMeta[][] = Array.from({ length: ROWS }, () =>
    Array.from({ length: COLS }, () => ({ jellyLayers: 0, blocker: 'none' }))
  );
  const grid: (Tile | null)[][] = Array.from({ length: ROWS }, () => Array(COLS).fill(null));

  cfg.layout.voids?.forEach(([r, c]) => (meta[r][c].blocker = 'void'));
  cfg.layout.jelly1?.forEach(([r, c]) => (meta[r][c].jellyLayers = 1));
  cfg.layout.jelly2?.forEach(([r, c]) => (meta[r][c].jellyLayers = 2));
  cfg.layout.chocolate?.forEach(([r, c]) => (meta[r][c].blocker = 'chocolate'));

  // Mark bottom exits if level has ingredients
  if (cfg.layout.ingredients && cfg.layout.ingredients > 0) {
    for (let c = 0; c < COLS; c++) {
      if (meta[ROWS - 1][c].blocker !== 'void') meta[ROWS - 1][c].isExit = true;
    }
  }

  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      if (meta[r][c].blocker !== 'none') continue;
      let color: CandyColor;
      do {
        color = randColor();
      } while (
        (c >= 2 && grid[r][c - 1]?.color === color && grid[r][c - 2]?.color === color) ||
        (r >= 2 && grid[r - 1][c]?.color === color && grid[r - 2][c]?.color === color)
      );
      grid[r][c] = { id: uid(), color, special: 'none' };
    }
  }

  cfg.layout.locks?.forEach(([r, c]) => {
    if (grid[r][c]) grid[r][c]!.isLocked = true;
  });

  // Spawn initial ingredients near top rows
  let spawnedIngredients = 0;
  const totalIng = cfg.layout.ingredients || 0;
  if (totalIng > 0) {
    const candidateCols = [1, 3, 4, 6, 2, 5];
    for (let i = 0; i < totalIng; i++) {
      const col = candidateCols[i % candidateCols.length];
      for (let r = 0; r < 3; r++) {
        if (grid[r][col] && !grid[r][col]!.isIngredient && !grid[r][col]!.isLocked) {
          grid[r][col] = { id: uid(), color: 'red', special: 'none', isIngredient: true };
          spawnedIngredients++;
          break;
        }
      }
    }
  }

  // Apply Win-Streak Fire Crown Pre-Level Boosters
  const streakBonuses = Math.min(winStreak, 3);
  for (let b = 0; b < streakBonuses; b++) {
    const rr = 1 + Math.floor(Math.random() * (ROWS - 2));
    const cc = 1 + Math.floor(Math.random() * (COLS - 2));
    const t = grid[rr][cc];
    if (t && !t.isIngredient && !t.isLocked) {
      t.special = b === 2 ? 'color-bomb' : b === 1 ? 'wrapped' : Math.random() > 0.5 ? 'striped-h' : 'striped-v';
    }
  }

  return { grid, meta, spawnedIngredients };
}

interface MatchCluster {
  cells: { r: number; c: number }[];
  color: CandyColor;
  spawnSpecial: SpecialType;
  spawnPos: { r: number; c: number };
}

function scanMatches(
  board: (Tile | null)[][],
  lastSwap?: { r1: number; c1: number; r2: number; c2: number }
): MatchCluster[] {
  const hRuns: { r: number; c: number }[][] = [];
  const vRuns: { r: number; c: number }[][] = [];

  for (let r = 0; r < ROWS; r++) {
    let c = 0;
    while (c < COLS) {
      const t = board[r][c];
      if (!t || t.special === 'color-bomb' || t.isIngredient) {
        c++;
        continue;
      }
      let end = c + 1;
      while (
        end < COLS &&
        board[r][end]?.color === t.color &&
        board[r][end]?.special !== 'color-bomb' &&
        !board[r][end]?.isIngredient
      ) {
        end++;
      }
      if (end - c >= 3) {
        const run = [];
        for (let k = c; k < end; k++) run.push({ r, c: k });
        hRuns.push(run);
      }
      c = end;
    }
  }

  for (let c = 0; c < COLS; c++) {
    let r = 0;
    while (r < ROWS) {
      const t = board[r][c];
      if (!t || t.special === 'color-bomb' || t.isIngredient) {
        r++;
        continue;
      }
      let end = r + 1;
      while (
        end < ROWS &&
        board[end][c]?.color === t.color &&
        board[end][c]?.special !== 'color-bomb' &&
        !board[end][c]?.isIngredient
      ) {
        end++;
      }
      if (end - r >= 3) {
        const run = [];
        for (let k = r; k < end; k++) run.push({ r: k, c });
        vRuns.push(run);
      }
      r = end;
    }
  }

  const clusters: MatchCluster[] = [];
  const usedH = new Set<number>();
  const usedV = new Set<number>();
  for (let i = 0; i < hRuns.length; i++) {
    for (let j = 0; j < vRuns.length; j++) {
      const cross = hRuns[i].find((hc) => vRuns[j].some((vc) => vc.r === hc.r && vc.c === hc.c));
      if (cross) {
        usedH.add(i);
        usedV.add(j);
        const map = new Map<string, { r: number; c: number }>();
        [...hRuns[i], ...vRuns[j]].forEach((cell) => map.set(`${cell.r},${cell.c}`, cell));
        const isFive = hRuns[i].length >= 5 || vRuns[j].length >= 5;
        clusters.push({
          cells: Array.from(map.values()),
          color: board[cross.r][cross.c]!.color,
          spawnSpecial: isFive ? 'color-bomb' : 'wrapped',
          spawnPos: cross,
        });
      }
    }
  }

  hRuns.forEach((run, i) => {
    if (usedH.has(i)) return;
    const spawnSpecial: SpecialType =
      run.length >= 5 ? 'color-bomb' : run.length === 4 ? 'striped-v' : 'none';
    const pos =
      run.find(
        (cell) =>
          (lastSwap && cell.r === lastSwap.r1 && cell.c === lastSwap.c1) ||
          (lastSwap && cell.r === lastSwap.r2 && cell.c === lastSwap.c2)
      ) || run[Math.floor(run.length / 2)];
    clusters.push({ cells: run, color: board[run[0].r][run[0].c]!.color, spawnSpecial, spawnPos: pos });
  });

  vRuns.forEach((run, j) => {
    if (usedV.has(j)) return;
    const spawnSpecial: SpecialType =
      run.length >= 5 ? 'color-bomb' : run.length === 4 ? 'striped-h' : 'none';
    const pos =
      run.find(
        (cell) =>
          (lastSwap && cell.r === lastSwap.r1 && cell.c === lastSwap.c1) ||
          (lastSwap && cell.r === lastSwap.r2 && cell.c === lastSwap.c2)
      ) || run[Math.floor(run.length / 2)];
    clusters.push({ cells: run, color: board[run[0].r][run[0].c]!.color, spawnSpecial, spawnPos: pos });
  });

  return clusters;
}

function findAvailableMove(
  board: (Tile | null)[][],
  meta: CellMeta[][]
): { r1: number; c1: number; r2: number; c2: number } | null {
  const dirs = [
    [0, 1],
    [1, 0],
  ];
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const a = board[r][c];
      if (!a || a.isLocked || meta[r][c].blocker !== 'none') continue;
      for (const [dr, dc] of dirs) {
        const nr = r + dr;
        const nc = c + dc;
        if (nr >= ROWS || nc >= COLS) continue;
        const b = board[nr][nc];
        if (!b || b.isLocked || meta[nr][nc].blocker !== 'none') continue;
        if (a.special === 'color-bomb' || b.special === 'color-bomb') {
          return { r1: r, c1: c, r2: nr, c2: nc };
        }
        const clone = board.map((row) => [...row]);
        clone[r][c] = b;
        clone[nr][nc] = a;
        if (scanMatches(clone).length > 0) return { r1: r, c1: c, r2: nr, c2: nc };
      }
    }
  }
  return null;
}
export default function CandyCrushUltimate() {
  // Persistent Profile State
  const [profile, setProfile] = useState<PlayerProfile>(DEFAULT_PROFILE);
  const [screen, setScreen] = useState<'map' | 'game'>('map');
  const [activeLevel, setActiveLevel] = useState<LevelConfig>(CAMPAIGN_LEVELS[0]);

  // Board & Gameplay State
  const [board, setBoard] = useState<(Tile | null)[][]>([]);
  const [meta, setMeta] = useState<CellMeta[][]>([]);
  const [score, setScore] = useState(0);
  const [movesLeft, setMovesLeft] = useState(20);
  const [ingredientsCollected, setIngredientsCollected] = useState(0);
  const [chocolateCleared, setChocolateCleared] = useState(0);
  const [selected, setSelected] = useState<{ r: number; c: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [combo, setCombo] = useState(0);
  const [shake, setShake] = useState(false);
  const [muted, setMuted] = useState(false);
  const [activeBooster, setActiveBooster] = useState<'none' | 'hammer' | 'freeSwitch' | 'colorBomb'>('none');
  const [hint, setHint] = useState<{ r1: number; c1: number; r2: number; c2: number } | null>(null);
  const [floatingTexts, setFloatingTexts] = useState<FloatingText[]>([]);
  const [outcome, setOutcome] = useState<'playing' | 'sugar-crush' | 'won' | 'lost'>('playing');

  // Refs for Canvas FX & Touch Input
  const fxCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const particlesRef = useRef<Particle[]>([]);
  const beamsRef = useRef<LaserBeam[]>([]);
  const swipeStartRef = useRef<{ r: number; c: number; x: number; y: number } | null>(null);

  // Load saved profile from localStorage
  useEffect(() => {
    try {
      const saved = localStorage.getItem('candy_saga_pro_v1');
      if (saved) setProfile({ ...DEFAULT_PROFILE, ...JSON.parse(saved) });
    } catch {
      // Ignore storage errors
    }
  }, []);

  const persistProfile = useCallback((updater: (prev: PlayerProfile) => PlayerProfile) => {
    setProfile((prev) => {
      const next = updater(prev);
      try {
        localStorage.setItem('candy_saga_pro_v1', JSON.stringify(next));
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  }, []);

  // 60 FPS Canvas Particle & Laser Beam Loop
  useEffect(() => {
    let rafId: number;
    const renderFx = () => {
      const canvas = fxCanvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);

          // Render Laser Beams
          beamsRef.current = beamsRef.current.filter((b) => b.alpha > 0.02);
          for (const beam of beamsRef.current) {
            ctx.save();
            ctx.globalAlpha = beam.alpha;
            ctx.strokeStyle = beam.color;
            ctx.lineWidth = beam.width;
            ctx.lineCap = 'round';
            ctx.shadowColor = beam.color;
            ctx.shadowBlur = 16;
            ctx.beginPath();
            ctx.moveTo(beam.x1, beam.y1);
            ctx.lineTo(beam.x2, beam.y2);
            ctx.stroke();
            ctx.restore();
            beam.alpha *= 0.86;
            beam.width *= 0.94;
          }

          // Render Shatter Particles
          particlesRef.current = particlesRef.current.filter((p) => p.life < p.maxLife);
          for (const p of particlesRef.current) {
            p.x += p.vx;
            p.y += p.vy;
            p.vy += 0.22; // Gravity
            p.life++;
            p.alpha = 1 - p.life / p.maxLife;
            ctx.save();
            ctx.globalAlpha = p.alpha;
            ctx.fillStyle = p.color;
            ctx.beginPath();
            ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        }
      }
      rafId = requestAnimationFrame(renderFx);
    };
    rafId = requestAnimationFrame(renderFx);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const spawnCellParticles = (r: number, c: number, color: string, count = 10) => {
    const canvas = fxCanvasRef.current;
    if (!canvas) return;
    const cellW = canvas.width / COLS;
    const cellH = canvas.height / ROWS;
    const cx = (c + 0.5) * cellW;
    const cy = (r + 0.5) * cellH;
    for (let i = 0; i < count; i++) {
      const angle = Math.random() * Math.PI * 2;
      const speed = 1.5 + Math.random() * 4.5;
      particlesRef.current.push({
        x: cx,
        y: cy,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 1.5,
        size: 2.5 + Math.random() * 3.5,
        color,
        alpha: 1,
        life: 0,
        maxLife: 22 + Math.floor(Math.random() * 14),
      });
    }
  };

  const spawnLaser = (r1: number, c1: number, r2: number, c2: number, color = '#ffffff', width = 14) => {
    const canvas = fxCanvasRef.current;
    if (!canvas) return;
    const cellW = canvas.width / COLS;
    const cellH = canvas.height / ROWS;
    beamsRef.current.push({
      x1: (c1 + 0.5) * cellW,
      y1: (r1 + 0.5) * cellH,
      x2: (c2 + 0.5) * cellW,
      y2: (r2 + 0.5) * cellH,
      color,
      alpha: 0.95,
      width,
    });
  };

  const pushFloatingText = (r: number, c: number, text: string, sub?: string) => {
    const id = uid();
    setFloatingTexts((prev) => [...prev, { id, r, c, text, sub }]);
    setTimeout(() => setFloatingTexts((prev) => prev.filter((item) => item.id !== id)), 950);
  };

  // Idle Move Hint Timer
  useEffect(() => {
    if (screen !== 'game' || busy || outcome !== 'playing') {
      setHint(null);
      return;
    }
    const timer = setTimeout(() => setHint(findAvailableMove(board, meta)), 4200);
    return () => clearTimeout(timer);
  }, [board, meta, busy, outcome, screen]);

  const launchLevel = (lvl: LevelConfig) => {
    const { grid, meta: initialMeta } = buildLevelState(lvl, profile.winStreak);
    setActiveLevel(lvl);
    setBoard(grid);
    setMeta(initialMeta);
    setScore(0);
    setMovesLeft(lvl.moves);
    setIngredientsCollected(0);
    setChocolateCleared(0);
    setSelected(null);
    setActiveBooster('none');
    setOutcome('playing');
    setScreen('game');
  };

  const expandSpecialEffect = (
    grid: (Tile | null)[][],
    cellMeta: CellMeta[][],
    r: number,
    c: number,
    toClear: Set<string>,
    visited: Set<string>
  ) => {
    const key = `${r},${c}`;
    toClear.add(key);
    const tile = grid[r]?.[c];
    if (!tile || tile.special === 'none' || visited.has(key)) return;
    visited.add(key);

    if (tile.special === 'striped-h') {
      spawnLaser(r, 0, r, COLS - 1, HEX_COLORS[tile.color], 18);
      for (let col = 0; col < COLS; col++) {
        if (cellMeta[r][col].blocker !== 'void') expandSpecialEffect(grid, cellMeta, r, col, toClear, visited);
      }
    } else if (tile.special === 'striped-v') {
      spawnLaser(0, c, ROWS - 1, c, HEX_COLORS[tile.color], 18);
      for (let row = 0; row < ROWS; row++) {
        if (cellMeta[row][c].blocker !== 'void') expandSpecialEffect(grid, cellMeta, row, c, toClear, visited);
      }
    } else if (tile.special === 'wrapped') {
      spawnCellParticles(r, c, '#ffffff', 24);
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const nr = r + dr;
          const nc = c + dc;
          if (nr >= 0 && nr < ROWS && nc >= 0 && nc < COLS && cellMeta[nr][nc].blocker !== 'void') {
            expandSpecialEffect(grid, cellMeta, nr, nc, toClear, visited);
          }
        }
      }
    } else if (tile.special === 'color-bomb') {
      const targetColor = randColor();
      for (let row = 0; row < ROWS; row++) {
        for (let col = 0; col < COLS; col++) {
          if (grid[row][col]?.color === targetColor) {
            spawnLaser(r, c, row, col, HEX_COLORS[targetColor], 8);
            expandSpecialEffect(grid, cellMeta, row, col, toClear, visited);
          }
        }
      }
    }
  };

  const runCascadeEngine = useCallback(
    async (
      startGrid: (Tile | null)[][],
      startMeta: CellMeta[][],
      lastSwap?: { r1: number; c1: number; r2: number; c2: number },
      forcedTargets?: Set<string>,
      isPlayerTurn = true
    ) => {
      let grid = startGrid.map((r) => r.map((t) => (t ? { ...t, isNew: false } : null)));
      let cellMeta = startMeta.map((r) => r.map((m) => ({ ...m })));
      let step = 0;
      let anyChocolateDestroyedThisTurn = false;
      let newlyCollectedIngredients = 0;
      let newlyClearedChocolate = 0;

      while (true) {
        const matches = step === 0 && forcedTargets ? [] : scanMatches(grid, step === 0 ? lastSwap : undefined);
        if (matches.length === 0 && !(step === 0 && forcedTargets && forcedTargets.size > 0)) break;

        step++;
        setCombo(step);

        const toClear = new Set<string>(step === 0 && forcedTargets ? forcedTargets : []);
        const visitedSpecials = new Set<string>();
        const spawns: { r: number; c: number; tile: Tile }[] = [];
        let specialCreated = false;

        for (const group of matches) {
          if (group.spawnSpecial !== 'none') {
            specialCreated = true;
            spawns.push({
              r: group.spawnPos.r,
              c: group.spawnPos.c,
              tile: { id: uid(), color: group.color, special: group.spawnSpecial },
            });
          }
          for (const cell of group.cells) {
            expandSpecialEffect(grid, cellMeta, cell.r, cell.c, toClear, visitedSpecials);
          }
        }

        if (visitedSpecials.size > 0 || (forcedTargets && forcedTargets.size > 5)) {
          audio.blast();
          setShake(true);
          setTimeout(() => setShake(false), 300);
        } else {
          audio.match(step, specialCreated);
        }

        // Splash-damage adjacent Chocolate blockers
        const adjacentChoco = new Set<string>();
        toClear.forEach((coord) => {
          const [r, c] = coord.split(',').map(Number);
          [
            [r - 1, c],
            [r + 1, c],
            [r, c - 1],
            [r, c + 1],
          ].forEach(([nr, nc]) => {
            if (nr >= 0 && nr < ROWS && nc >= 0 && nc < COLS && cellMeta[nr][nc].blocker === 'chocolate') {
              adjacentChoco.add(`${nr},${nc}`);
            }
          });
        });

        // Mark tiles for pop animation & emit particles
        let anchorCoord: [number, number] | null = null;
        toClear.forEach((coord) => {
          const [r, c] = coord.split(',').map(Number);
          if (!anchorCoord) anchorCoord = [r, c];
          const tile = grid[r][c];
          if (tile && !tile.isIngredient) {
            grid[r][c] = { ...tile, isMatched: true };
            spawnCellParticles(r, c, HEX_COLORS[tile.color], 8);
          }
        });
        setBoard(grid.map((r) => [...r]));
        await sleep(210);

        // Execute tile removal, unlock cages, peel jelly layers, clear chocolate
        toClear.forEach((coord) => {
          const [r, c] = coord.split(',').map(Number);
          const tile = grid[r][c];
          if (tile?.isIngredient) return; // Ingredients cannot be destroyed, only dropped

          if (tile?.isLocked) {
            // Break lock first instead of removing candy
            grid[r][c] = { ...tile, isLocked: false, isMatched: false };
          } else {
            grid[r][c] = null;
          }

          if (cellMeta[r][c].jellyLayers > 0) {
            cellMeta[r][c].jellyLayers -= 1;
          }
          if (cellMeta[r][c].blocker === 'chocolate') {
            cellMeta[r][c].blocker = 'none';
            anyChocolateDestroyedThisTurn = true;
            newlyClearedChocolate++;
            spawnCellParticles(r, c, '#78350f', 12);
          }
        });

        adjacentChoco.forEach((coord) => {
          const [r, c] = coord.split(',').map(Number);
          cellMeta[r][c].blocker = 'none';
          anyChocolateDestroyedThisTurn = true;
          newlyClearedChocolate++;
          spawnCellParticles(r, c, '#78350f', 12);
        });

        for (const sp of spawns) {
          if (!grid[sp.r][sp.c]?.isIngredient) {
            grid[sp.r][sp.c] = sp.tile;
          }
        }

        const gained = toClear.size * 75 * step;
        setScore((s) => s + gained);
        if (anchorCoord) {
          pushFloatingText(anchorCoord[0], anchorCoord[1], `+${gained}`, step > 1 ? `${step}x Combo!` : undefined);
        }

        setBoard(grid.map((r) => [...r]));
        setMeta(cellMeta.map((r) => r.map((m) => ({ ...m }))));
        await sleep(130);

        // Gravity & Ingredient Exit Collection Loop
        let dropped = true;
        while (dropped) {
          dropped = false;
          // Check bottom exits for ingredients
          for (let c = 0; c < COLS; c++) {
            for (let r = ROWS - 1; r >= 0; r--) {
              if (grid[r][c]?.isIngredient && cellMeta[r][c].isExit) {
                grid[r][c] = null;
                newlyCollectedIngredients++;
                audio.ingredientDrop();
                spawnCellParticles(r, c, '#fbbf24', 20);
                pushFloatingText(r, c, 'CHERRY!', '+500');
                setScore((s) => s + 500);
                dropped = true;
              }
            }
          }
          for (let c = 0; c < COLS; c++) {
            for (let r = ROWS - 1; r > 0; r--) {
              if (grid[r][c] === null && cellMeta[r][c].blocker === 'none') {
                // Find nearest movable tile above in same column before hitting an obstacle
                for (let above = r - 1; above >= 0; above--) {
                  if (cellMeta[above][c].blocker !== 'none' || grid[above][c]?.isLocked) {
                    break; // Blocked from falling straight down
                  }
                  if (grid[above][c] !== null) {
                    grid[r][c] = grid[above][c];
                    grid[above][c] = null;
                    dropped = true;
                    break;
                  }
                }
              }
            }

            // Spawn fresh candies at top open cells
            for (let r = 0; r < ROWS; r++) {
              if (cellMeta[r][c].blocker !== 'none' || grid[r][c]?.isLocked) break;
              if (grid[r][c] === null) {
                grid[r][c] = { id: uid(), color: randColor(), special: 'none', isNew: true };
                dropped = true;
              }
            }
          }
        }

        setBoard(grid.map((r) => [...r]));
        await sleep(220);
      }

      // Chocolate Spawner Rule: If level has chocolate and player cleared 0 chocolate this turn, spread 1 tile!
      if (isPlayerTurn && !anyChocolateDestroyedThisTurn) {
        const chocoCells: [number, number][] = [];
        for (let r = 0; r < ROWS; r++) {
          for (let c = 0; c < COLS; c++) {
            if (cellMeta[r][c].blocker === 'chocolate') chocoCells.push([r, c]);
          }
        }
        if (chocoCells.length > 0) {
          const candidates: [number, number][] = [];
          chocoCells.forEach(([r, c]) => {
            [
              [r - 1, c],
              [r + 1, c],
              [r, c - 1],
              [r, c + 1],
            ].forEach(([nr, nc]) => {
              if (
                nr >= 0 &&
                nr < ROWS &&
                nc >= 0 &&
                nc < COLS &&
                cellMeta[nr][nc].blocker === 'none' &&
                grid[nr][nc] &&
                !grid[nr][nc]!.isIngredient &&
                grid[nr][nc]!.special === 'none'
              ) {
                candidates.push([nr, nc]);
              }
            });
          });
          if (candidates.length > 0) {
            const [tr, tc] = candidates[Math.floor(Math.random() * candidates.length)];
            cellMeta[tr][tc].blocker = 'chocolate';
            grid[tr][tc] = null;
            setBoard(grid.map((r) => [...r]));
            setMeta(cellMeta.map((r) => r.map((m) => ({ ...m }))));
          }
        }
      }

      // Auto-Shuffle if Deadlocked
      if (!findAvailableMove(grid, cellMeta)) {
        const movableCoords: [number, number][] = [];
        const movableTiles: Tile[] = [];
        for (let r = 0; r < ROWS; r++) {
          for (let c = 0; c < COLS; c++) {
            const t = grid[r][c];
            if (t && !t.isLocked && !t.isIngredient && cellMeta[r][c].blocker === 'none') {
              movableCoords.push([r, c]);
              movableTiles.push(t);
            }
          }
        }
        for (let i = movableTiles.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [movableTiles[i], movableTiles[j]] = [movableTiles[j], movableTiles[i]];
        }
        movableCoords.forEach(([r, c], idx) => {
          grid[r][c] = { ...movableTiles[idx], isNew: true };
        });
        setBoard(grid.map((r) => [...r]));
      }

      if (newlyCollectedIngredients > 0) setIngredientsCollected((v) => v + newlyCollectedIngredients);
      if (newlyClearedChocolate > 0) setChocolateCleared((v) => v + newlyClearedChocolate);
      setCombo(0);

      return {
        finalGrid: grid,
        finalMeta: cellMeta,
        addedIngredients: newlyCollectedIngredients,
        addedChocolate: newlyClearedChocolate,
      };
    },
    []
  );

  // Trigger End-of-Level Sugar Crush Bonus Sequence
  const triggerSugarCrushVictory = async (
    currentGrid: (Tile | null)[][],
    currentMeta: CellMeta[][],
    unusedMoves: number
  ) => {
    setOutcome('sugar-crush');
    audio.victory();
    let workingGrid = currentGrid.map((r) => [...r]);

    const bonusCount = Math.min(unusedMoves, 8);
    for (let i = 0; i < bonusCount; i++) {
      const rr = Math.floor(Math.random() * ROWS);
      const cc = Math.floor(Math.random() * COLS);
      const target = workingGrid[rr][cc];
      if (target && !target.isIngredient && currentMeta[rr][cc].blocker === 'none') {
        workingGrid[rr][cc] = {
          ...target,
          special: Math.random() > 0.5 ? 'striped-h' : 'striped-v',
        };
        setBoard(workingGrid.map((r) => [...r]));
        await sleep(160);
        const blastSet = new Set<string>();
        expandSpecialEffect(workingGrid, currentMeta, rr, cc, blastSet, new Set());
        const res = await runCascadeEngine(workingGrid, currentMeta, undefined, blastSet, false);
        workingGrid = res.finalGrid;
      }
    }

    setMovesLeft(0);
    setOutcome('won');

    // Save Progression & Rewards
    setScore((finalScore) => {
      const earnedStars =
        finalScore >= activeLevel.targetScore * 1.45 ? 3 : finalScore >= activeLevel.targetScore ? 2 : 1;
      persistProfile((prev) => ({
        ...prev,
        unlockedLevel: Math.max(prev.unlockedLevel, Math.min(CAMPAIGN_LEVELS.length, activeLevel.id + 1)),
        stars: { ...prev.stars, [activeLevel.id]: Math.max(prev.stars[activeLevel.id] || 0, earnedStars) },
        highScores: { ...prev.highScores, [activeLevel.id]: Math.max(prev.highScores[activeLevel.id] || 0, finalScore) },
        gold: prev.gold + 35 + earnedStars * 15,
        winStreak: prev.winStreak + 1,
      }));
      return finalScore;
    });
  };

  const checkLevelCompletion = async (
    latestGrid: (Tile | null)[][],
    latestMeta: CellMeta[][],
    remainingMoves: number,
    totalIng: number,
    totalChoco: number
  ) => {
    const remainingJelly = latestMeta.flat().reduce((acc, cell) => acc + cell.jellyLayers, 0);
    const remainingChocoOnBoard = latestMeta.flat().filter((cell) => cell.blocker === 'chocolate').length;

    const allObjectivesMet = activeLevel.objectives.every((obj) => {
      if (obj.type === 'jelly') return remainingJelly === 0;
      if (obj.type === 'ingredients') return totalIng >= obj.target;
      if (obj.type === 'chocolate') return remainingChocoOnBoard === 0 && totalChoco >= obj.target;
      return true;
    });

    if (allObjectivesMet) {
      await triggerSugarCrushVictory(latestGrid, latestMeta, remainingMoves);
    } else if (remainingMoves <= 0) {
      setOutcome('lost');
      persistProfile((prev) => ({
        ...prev,
        lives: Math.max(0, prev.lives - 1),
        winStreak: 0,
      }));
    }
  };

  const handleSwap = async (r1: number, c1: number, r2: number, c2: number) => {
    if (busy || outcome !== 'playing') return;
    if (Math.abs(r1 - r2) + Math.abs(c1 - c2) !== 1) return;
    if (meta[r1][c1].blocker !== 'none' || meta[r2][c2].blocker !== 'none') return;

    const tileA = board[r1][c1];
    const tileB = board[r2][c2];
    if (!tileA || !tileB || tileA.isLocked || tileB.isLocked) return;

    setBusy(true);
    setSelected(null);
    setHint(null);
    audio.swap();

    const swapped = board.map((r) => [...r]);
    swapped[r1][c1] = tileB;
    swapped[r2][c2] = tileA;
    setBoard(swapped);
    await sleep(190);

    // Free Switch Booster bypasses match requirement
    if (activeBooster === 'freeSwitch') {
      setActiveBooster('none');
      persistProfile((p) => ({ ...p, boosters: { ...p.boosters, freeSwitch: p.boosters.freeSwitch - 1 } }));
      const res = await runCascadeEngine(swapped, meta, { r1, c1, r2, c2 });
      await checkLevelCompletion(
        res.finalGrid,
        res.finalMeta,
        movesLeft,
        ingredientsCollected + res.addedIngredients,
        chocolateCleared + res.addedChocolate
      );
      setBusy(false);
      return;
    }

    // Special-on-Special & Color Bomb Combos
    const hasColorBomb = tileA.special === 'color-bomb' || tileB.special === 'color-bomb';
    const bothSpecial = tileA.special !== 'none' && tileB.special !== 'none';

    if (hasColorBomb || bothSpecial) {
      const forced = new Set<string>();
      const visited = new Set<string>();

      if (tileA.special === 'color-bomb' && tileB.special === 'color-bomb') {
        for (let r = 0; r < ROWS; r++) {
          for (let c = 0; c < COLS; c++) {
            if (meta[r][c].blocker !== 'void') forced.add(`${r},${c}`);
          }
        }
      } else if (hasColorBomb) {
        const bombCoord = tileA.special === 'color-bomb' ? { r: r2, c: c2 } : { r: r1, c: c1 };
        const other = tileA.special === 'color-bomb' ? tileB : tileA;
        forced.add(`${bombCoord.r},${bombCoord.c}`);
        for (let r = 0; r < ROWS; r++) {
          for (let c = 0; c < COLS; c++) {
            if (swapped[r][c]?.color === other.color && !swapped[r][c]?.isIngredient) {
              spawnLaser(bombCoord.r, bombCoord.c, r, c, HEX_COLORS[other.color], 10);
              if (other.special !== 'none') {
                swapped[r][c] = {
                  ...swapped[r][c]!,
                  special: other.special === 'wrapped' ? 'wrapped' : Math.random() > 0.5 ? 'striped-h' : 'striped-v',
                };
              }
              expandSpecialEffect(swapped, meta, r, c, forced, visited);
            }
          }
        }
      } else {
        // Striped/Wrapped Mega Cross
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            const nr = r2 + dr;
            const nc = c2 + dc;
            if (nr >= 0 && nr < ROWS && nc >= 0 && nc < COLS && meta[nr][nc].blocker !== 'void') {
              expandSpecialEffect(swapped, meta, nr, nc, forced, visited);
            }
          }
        }
        for (let i = 0; i < COLS; i++) expandSpecialEffect(swapped, meta, r2, i, forced, visited);
        for (let i = 0; i < ROWS; i++) expandSpecialEffect(swapped, meta, i, c2, forced, visited);
      }

      const nextMoves = movesLeft - 1;
      setMovesLeft(nextMoves);
      const res = await runCascadeEngine(swapped, meta, { r1, c1, r2, c2 }, forced);
      await checkLevelCompletion(
        res.finalGrid,
        res.finalMeta,
        nextMoves,
        ingredientsCollected + res.addedIngredients,
        chocolateCleared + res.addedChocolate
      );
      setBusy(false);
      return;
    }

    // Standard Match Check
    const matches = scanMatches(swapped, { r1, c1, r2, c2 });
    if (matches.length === 0) {
      audio.invalid();
      setBoard(board);
      await sleep(170);
      setBusy(false);
      return;
    }

    const nextMoves = movesLeft - 1;
    setMovesLeft(nextMoves);
    const res = await runCascadeEngine(swapped, meta, { r1, c1, r2, c2 });
    await checkLevelCompletion(
      res.finalGrid,
      res.finalMeta,
      nextMoves,
      ingredientsCollected + res.addedIngredients,
      chocolateCleared + res.addedChocolate
    );
    setBusy(false);
  };

  const handleCellTap = async (r: number, c: number) => {
    if (busy || outcome !== 'playing' || meta[r][c].blocker === 'void') return;

    // Lollipop Hammer Booster
    if (activeBooster === 'hammer') {
      setActiveBooster('none');
      persistProfile((p) => ({ ...p, boosters: { ...p.boosters, hammer: p.boosters.hammer - 1 } }));
      setBusy(true);
      const forced = new Set<string>([`${r},${c}`]);
      expandSpecialEffect(board, meta, r, c, forced, new Set());
      const res = await runCascadeEngine(board, meta, undefined, forced, false);
      await checkLevelCompletion(
        res.finalGrid,
        res.finalMeta,
        movesLeft,
        ingredientsCollected + res.addedIngredients,
        chocolateCleared + res.addedChocolate
      );
      setBusy(false);
      return;
    }

    // Color Bomb Injector Booster
    if (activeBooster === 'colorBomb' && board[r][c] && !board[r][c]!.isIngredient) {
      setActiveBooster('none');
      persistProfile((p) => ({ ...p, boosters: { ...p.boosters, colorBomb: p.boosters.colorBomb - 1 } }));
      const updated = board.map((row) => [...row]);
      updated[r][c] = { ...updated[r][c]!, special: 'color-bomb', isLocked: false };
      setBoard(updated);
      audio.swap();
      return;
    }

    if (!selected) {
      setSelected({ r, c });
      return;
    }
    if (selected.r === r && selected.c === c) {
      setSelected(null);
      return;
    }
    if (Math.abs(selected.r - r) + Math.abs(selected.c - c) === 1) {
      await handleSwap(selected.r, selected.c, r, c);
    } else {
      setSelected({ r, c });
    }
  };

  const handleShuffleBooster = () => {
    if (busy || profile.boosters.shuffle <= 0 || outcome !== 'playing') return;
    persistProfile((p) => ({ ...p, boosters: { ...p.boosters, shuffle: p.boosters.shuffle - 1 } }));
    const coords: [number, number][] = [];
    const tiles: Tile[] = [];
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        const t = board[r][c];
        if (t && !t.isLocked && !t.isIngredient && meta[r][c].blocker === 'none') {
          coords.push([r, c]);
          tiles.push(t);
        }
      }
    }
    for (let i = tiles.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [tiles[i], tiles[j]] = [tiles[j], tiles[i]];
    }
    const next = board.map((r) => [...r]);
    coords.forEach(([r, c], idx) => (next[r][c] = { ...tiles[idx], isNew: true }));
    setBoard(next);
    audio.swap();
  };

  const handleBuyExtraMoves = () => {
    if (profile.gold < 100) return;
    persistProfile((p) => ({ ...p, gold: p.gold - 100 }));
    setMovesLeft(5);
    setOutcome('playing');
  };

  // Live Objective Counters
  const remainingJellyCount = meta.flat().reduce((acc, cell) => acc + cell.jellyLayers, 0);
  const remainingChocolateCount = meta.flat().filter((cell) => cell.blocker === 'chocolate').length;
  if (screen === 'map') {
    const totalStars = Object.values(profile.stars).reduce((a, b) => a + b, 0);
    return (
      <main className="min-h-screen w-full bg-radial from-fuchsia-950 via-indigo-950 to-slate-950 text-white flex flex-col items-center justify-between p-4 sm:p-6 select-none">
        {/* Top Meta-Economy Bar */}
        <header className="w-full max-w-xl flex items-center justify-between bg-white/10 backdrop-blur-xl border border-white/15 rounded-2xl px-4 py-3 shadow-2xl">
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-1.5 bg-rose-500/20 border border-rose-400/40 px-3 py-1.5 rounded-xl">
              <Heart className="w-4 h-4 text-rose-400 fill-rose-400" />
              <span className="font-black text-sm">{profile.lives}/5</span>
            </div>
            <div className="flex items-center gap-1.5 bg-amber-500/20 border border-amber-400/40 px-3 py-1.5 rounded-xl">
              <Coins className="w-4 h-4 text-amber-300" />
              <span className="font-black text-sm text-amber-200">{profile.gold}</span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {profile.winStreak > 0 && (
              <div className="flex items-center gap-1 bg-gradient-to-r from-amber-500 to-orange-600 px-3 py-1.5 rounded-xl text-xs font-black shadow-lg">
                <Crown className="w-4 h-4 fill-white" />
                <span>Streak {profile.winStreak}</span>
              </div>
            )}
            <div className="flex items-center gap-1 bg-white/10 px-3 py-1.5 rounded-xl text-xs font-extrabold text-amber-300">
              <Star className="w-4 h-4 fill-amber-300" />
              <span>
                {totalStars}/{CAMPAIGN_LEVELS.length * 3}
              </span>
            </div>
          </div>
        </header>

        {/* Saga Title Banner */}
        <div className="text-center my-4">
          <div className="inline-flex items-center gap-2 px-4 py-1 rounded-full bg-pink-500/20 border border-pink-400/40 text-pink-200 text-xs font-bold uppercase tracking-widest mb-2">
            <Sparkles className="w-3.5 h-3.5" /> Royal Sugar Kingdom
          </div>
          <h1 className="text-3xl sm:text-4xl font-black tracking-tight bg-gradient-to-r from-pink-200 via-amber-200 to-cyan-200 bg-clip-text text-transparent">
            Candy Saga Ultimate
          </h1>
          {profile.winStreak > 0 && (
            <p className="text-xs text-amber-300 mt-1 font-semibold">
              Win-Streak Active: Starting next level with {Math.min(profile.winStreak, 3)} bonus special candies!
            </p>
          )}
        </div>

        {/* Interactive Winding Level Path */}
        <section className="w-full max-w-md flex-1 flex flex-col justify-center gap-3.5 my-2">
          {CAMPAIGN_LEVELS.map((lvl, index) => {
            const unlocked = lvl.id <= profile.unlockedLevel;
            const starsEarned = profile.stars[lvl.id] || 0;
            const offsetClass = index % 2 === 0 ? '-translate-x-4' : 'translate-x-4';

            return (
              <button
                key={lvl.id}
                disabled={!unlocked}
                onClick={() => launchLevel(lvl)}
                className={`group relative flex items-center justify-between p-4 rounded-2xl border transition-all ${offsetClass} ${
                  unlocked
                    ? 'bg-white/10 hover:bg-white/20 border-white/25 shadow-xl cursor-pointer active:scale-98'
                    : 'bg-white/[0.03] border-white/10 opacity-50 cursor-not-allowed'
                }`}
              >
                <div className="flex items-center gap-3.5 text-left">
                  <div
                    className={`w-12 h-12 rounded-2xl flex items-center justify-center font-black text-lg shadow-lg ${
                      unlocked
                        ? 'bg-gradient-to-br from-pink-500 to-amber-500 text-white'
                        : 'bg-slate-800 text-slate-500'
                    }`}
                  >
                    {unlocked ? lvl.id : <Lock className="w-5 h-5" />}
                  </div>
                  <div>
                    <div className="font-extrabold text-base flex items-center gap-2">
                      {lvl.name}
                      {starsEarned === 3 && <CheckCircle2 className="w-4 h-4 text-emerald-400" />}
                    </div>
                    <div className="text-xs text-purple-200">{lvl.subtitle}</div>
                  </div>
                </div>

                <div className="flex flex-col items-end gap-1">
                  <div className="flex gap-0.5">
                    {[1, 2, 3].map((s) => (
                      <Star
                        key={s}
                        className={`w-4 h-4 ${
                          s <= starsEarned ? 'text-amber-400 fill-amber-400' : 'text-white/20'
                        }`}
                      />
                    ))}
                  </div>
                  <span className="text-[11px] font-bold text-cyan-300">{lvl.moves} Moves</span>
                </div>
              </button>
            );
          })}
        </section>

        {/* Bottom Refill / Quick Actions */}
        <footer className="w-full max-w-xl flex items-center justify-between bg-white/10 backdrop-blur-md border border-white/15 rounded-2xl px-4 py-3 text-xs text-purple-200">
          <span>Tap any unlocked stage to enter</span>
          {profile.lives < 5 && (
            <button
              onClick={() => {
                if (profile.gold >= 50) {
                  persistProfile((p) => ({ ...p, gold: p.gold - 50, lives: 5 }));
                }
              }}
              className="px-3 py-1.5 rounded-xl bg-rose-500 hover:bg-rose-400 text-white font-bold flex items-center gap-1.5 transition"
            >
              <Heart className="w-3.5 h-3.5 fill-white" /> Refill Lives (50 Gold)
            </button>
          )}
        </footer>
      </main>
    );
  }
  const finalStarRating =
    score >= activeLevel.targetScore * 1.45 ? 3 : score >= activeLevel.targetScore ? 2 : 1;

  return (
    <main className="min-h-screen w-full bg-radial from-indigo-950 via-purple-950 to-slate-950 text-white flex flex-col items-center justify-between p-2.5 sm:p-5 select-none overflow-hidden">
      {/* Top Bar */}
      <header className="w-full max-w-lg flex items-center justify-between bg-white/10 backdrop-blur-xl border border-white/15 rounded-2xl px-3.5 py-2.5 shadow-xl">
        <button
          onClick={() => setScreen('map')}
          className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-extrabold transition"
        >
          <MapIcon className="w-4 h-4 text-pink-300" />
          <span>Map</span>
        </button>

        <div className="text-center">
          <div className="text-[10px] uppercase tracking-widest text-pink-300 font-bold">
            Stage {activeLevel.id}
          </div>
          <h2 className="text-sm sm:text-base font-black leading-tight">{activeLevel.name}</h2>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            onClick={() => {
              audio.muted = !muted;
              setMuted(!muted);
            }}
            className="p-2 rounded-xl bg-white/10 hover:bg-white/20 transition"
          >
            {muted ? <VolumeX className="w-4 h-4 text-rose-300" /> : <Volume2 className="w-4 h-4 text-emerald-300" />}
          </button>
          <button
            onClick={() => launchLevel(activeLevel)}
            className="p-2 rounded-xl bg-white/10 hover:bg-white/20 transition"
          >
            <RotateCcw className="w-4 h-4 text-sky-300" />
          </button>
        </div>
      </header>

      {/* HUD: Moves, Dynamic Objectives & Score */}
      <section className="w-full max-w-lg grid grid-cols-12 gap-2 my-1.5">
        <div className="col-span-3 bg-white/10 backdrop-blur-md border border-white/15 rounded-2xl p-2.5 flex flex-col items-center justify-center">
          <span className="text-[10px] uppercase font-bold text-purple-200">Moves</span>
          <span
            className={`text-2xl font-black tabular-nums ${
              movesLeft <= 5 ? 'text-rose-400 animate-pulse' : 'text-white'
            }`}
          >
            {movesLeft}
          </span>
        </div>

        <div className="col-span-5 bg-white/10 backdrop-blur-md border border-white/15 rounded-2xl p-2.5 flex flex-col items-center justify-center">
          <span className="text-[10px] uppercase font-bold text-cyan-200 mb-1">Objectives</span>
          <div className="flex items-center gap-3">
            {activeLevel.objectives.map((obj) => {
              if (obj.type === 'jelly') {
                return (
                  <div key="jelly" className="flex items-center gap-1 font-black text-base text-cyan-300">
                    <div className="w-4 h-4 rounded bg-cyan-400/40 border border-cyan-200" />
                    <span>{remainingJellyCount}</span>
                  </div>
                );
              }
              if (obj.type === 'ingredients') {
                const left = Math.max(0, obj.target - ingredientsCollected);
                return (
                  <div key="ing" className="flex items-center gap-1 font-black text-base text-rose-300">
                    <Cherry className="w-4 h-4 text-rose-400" />
                    <span>{left}</span>
                  </div>
                );
              }
              if (obj.type === 'chocolate') {
                return (
                  <div key="choco" className="flex items-center gap-1 font-black text-base text-amber-400">
                    <div className="w-4 h-4 rounded bg-amber-950 border border-amber-600" />
                    <span>{remainingChocolateCount}</span>
                  </div>
                );
              }
              return null;
            })}
          </div>
        </div>

        <div className="col-span-4 bg-white/10 backdrop-blur-md border border-white/15 rounded-2xl p-2.5 flex flex-col items-center justify-center">
          <span className="text-[10px] uppercase font-bold text-amber-200">Score</span>
          <span className="text-lg sm:text-xl font-black tabular-nums text-amber-300">
            {score.toLocaleString()}
          </span>
        </div>
      </section>

      {/* Status / Combo Pill */}
      <div className="h-6 flex items-center justify-center">
        {outcome === 'sugar-crush' && (
          <div className="px-4 py-0.5 rounded-full bg-gradient-to-r from-pink-500 via-amber-400 to-cyan-400 text-slate-950 text-xs font-black uppercase tracking-wider animate-bounce">
            Sugar Crush Bonus Cascade!
          </div>
        )}
        {outcome === 'playing' && combo > 1 && (
          <div className="flex items-center gap-1 px-3 py-0.5 rounded-full bg-gradient-to-r from-amber-500 to-pink-500 text-xs font-black uppercase">
            <Flame className="w-3.5 h-3.5 fill-white" /> {combo}x Cascade!
          </div>
        )}
        {outcome === 'playing' && activeBooster !== 'none' && (
          <div className="px-3 py-0.5 rounded-full bg-amber-400 text-indigo-950 text-xs font-black uppercase animate-pulse">
            {activeBooster === 'hammer' && 'Tap any tile or blocker to smash!'}
            {activeBooster === 'freeSwitch' && 'Swap any two adjacent candies freely!'}
            {activeBooster === 'colorBomb' && 'Tap any candy to transform into a Color Bomb!'}
          </div>
        )}
      </div>

      {/* Main 8x8 Board + Canvas FX Overlay */}
      <section
        className={`relative w-full max-w-[440px] aspect-square bg-indigo-950/85 backdrop-blur-xl p-2 sm:p-2.5 rounded-3xl border-2 border-white/20 shadow-[0_24px_64px_rgba(0,0,0,0.75)] ${
          shake ? 'animate-[bounce_0.14s_ease-in-out_2]' : ''
        }`}
      >
        <div className="w-full h-full grid grid-cols-8 grid-rows-8 gap-1">
          {board.map((row, r) =>
            row.map((tile, c) => {
              const cell = meta[r]?.[c];
              if (!cell || cell.blocker === 'void') {
                return <div key={`${r}-${c}`} className="rounded-xl bg-transparent" />;
              }

              const isSel = selected?.r === r && selected?.c === c;
              const isHint = (hint?.r1 === r && hint?.c1 === c) || (hint?.r2 === r && hint?.c2 === c);

              return (
                <div
                  key={`${r}-${c}`}
                  onClick={() => handleCellTap(r, c)}
                  onPointerDown={(e) => {
                    swipeStartRef.current = { r, c, x: e.clientX, y: e.clientY };
                  }}
                  onPointerUp={(e) => {
                    if (!swipeStartRef.current) return;
                    const dx = e.clientX - swipeStartRef.current.x;
                    const dy = e.clientY - swipeStartRef.current.y;
                    const start = swipeStartRef.current;
                    swipeStartRef.current = null;
                    if (Math.max(Math.abs(dx), Math.abs(dy)) > 20) {
                      if (Math.abs(dx) > Math.abs(dy)) {
                        handleSwap(start.r, start.c, start.r, start.c + (dx > 0 ? 1 : -1));
                      } else {
                        handleSwap(start.r, start.c, start.r + (dy > 0 ? 1 : -1), start.c);
                      }
                    }
                  }}
                  className={`relative rounded-xl flex items-center justify-center cursor-pointer transition-all touch-none ${
                    cell.jellyLayers === 2
                      ? 'bg-cyan-300/45 border-2 border-white shadow-[inset_0_0_14px_rgba(255,255,255,0.7)]'
                      : cell.jellyLayers === 1
                      ? 'bg-cyan-400/25 border-2 border-cyan-300/75 shadow-[inset_0_0_10px_rgba(34,211,238,0.45)]'
                      : (r + c) % 2 === 0
                      ? 'bg-white/[0.04]'
                      : 'bg-white/[0.09]'
                  } ${isSel ? 'ring-2 ring-white bg-white/25 scale-105 z-10' : ''} ${
                    isHint ? 'ring-2 ring-amber-300 animate-pulse' : ''
                  }`}
                >
                  {/* Dark Chocolate Blocker */}
                  {cell.blocker === 'chocolate' && (
                    <div className="w-[88%] h-[88%] rounded-xl bg-gradient-to-br from-amber-800 via-amber-950 to-stone-950 border-2 border-amber-600/80 shadow-lg flex items-center justify-center">
                      <div className="w-3/5 h-3/5 rounded border border-amber-700/50 bg-amber-900/40" />
                    </div>
                  )}

                  {/* Candy or Ingredient Piece */}
                  {tile && cell.blocker === 'none' && <CandySprite tile={tile} />}

                  {/* Ingredient Drop Exit Indicator */}
                  {cell.isExit && (
                    <div className="absolute -bottom-1.5 inset-x-2 h-1 rounded-full bg-emerald-400 shadow-[0_0_8px_#34d399]" />
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* High-FPS Canvas Particle & Laser Overlay */}
        <canvas
          ref={fxCanvasRef}
          width={440}
          height={440}
          className="pointer-events-none absolute inset-0 w-full h-full z-20 rounded-3xl"
        />

        {/* Floating Score & Combo Callouts */}
        {floatingTexts.map((ft) => (
          <div
            key={ft.id}
            style={{ top: `${(ft.r / ROWS) * 100 + 3}%`, left: `${(ft.c / COLS) * 100 + 2}%` }}
            className="pointer-events-none absolute z-30 flex flex-col items-center drop-shadow-[0_2px_6px_rgba(0,0,0,0.95)] animate-bounce"
          >
            <span className="font-black text-sm sm:text-base text-amber-200">{ft.text}</span>
            {ft.sub && <span className="text-[10px] font-black uppercase text-pink-300">{ft.sub}</span>}
          </div>
        ))}

        {/* End-of-Level Modal */}
        {(outcome === 'won' || outcome === 'lost') && (
          <div className="absolute inset-0 z-40 rounded-3xl bg-indigo-950/92 backdrop-blur-md flex flex-col items-center justify-center p-6 text-center">
            <div
              className={`w-16 h-16 rounded-2xl flex items-center justify-center shadow-2xl mb-3 ${
                outcome === 'won'
                  ? 'bg-gradient-to-tr from-amber-400 to-pink-500'
                  : 'bg-gradient-to-tr from-rose-600 to-slate-800'
              }`}
            >
              {outcome === 'won' ? <Trophy className="w-9 h-9 text-white" /> : <ShieldAlert className="w-9 h-9 text-white" />}
            </div>

            <h3 className="text-2xl sm:text-3xl font-black">
              {outcome === 'won' ? 'Sweet Victory!' : 'Out of Moves!'}
            </h3>
            <p className="text-xs sm:text-sm text-purple-200 mt-1">
              {outcome === 'won'
                ? `+${35 + finalStarRating * 15} Gold Bars earned!`
                : 'Keep your Win-Streak alive with +5 Extra Moves!'}
            </p>

            {outcome === 'won' && (
              <div className="flex items-center gap-2 my-3">
                {[1, 2, 3].map((s) => (
                  <Star
                    key={s}
                    className={`w-8 h-8 ${
                      s <= finalStarRating ? 'text-amber-400 fill-amber-400' : 'text-white/20'
                    }`}
                  />
                ))}
              </div>
            )}

            <div className="text-lg font-black text-amber-300 my-3">Score: {score.toLocaleString()}</div>

            <div className="flex flex-wrap justify-center gap-2.5 mt-1">
              {outcome === 'lost' && profile.gold >= 100 && (
                <button
                  onClick={handleBuyExtraMoves}
                  className="px-5 py-3 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-600 font-black text-xs sm:text-sm flex items-center gap-1.5 shadow-lg"
                >
                  <Plus className="w-4 h-4" /> +5 Moves (100 Gold)
                </button>
              )}
              <button
                onClick={() => launchLevel(activeLevel)}
                className="px-5 py-3 rounded-xl bg-white/15 hover:bg-white/25 font-bold text-xs sm:text-sm flex items-center gap-1.5"
              >
                <RotateCcw className="w-4 h-4" /> Retry
              </button>
              {outcome === 'won' && (
                <button
                  onClick={() => {
                    const nextLvl = CAMPAIGN_LEVELS[activeLevel.id % CAMPAIGN_LEVELS.length];
                    launchLevel(nextLvl);
                  }}
                  className="px-6 py-3 rounded-xl bg-gradient-to-r from-pink-500 to-amber-500 font-black text-xs sm:text-sm flex items-center gap-1.5 shadow-lg"
                >
                  Next Stage <ArrowRight className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Bottom 4-Slot Power-Up Booster Dock */}
      <footer className="w-full max-w-lg grid grid-cols-4 gap-2 bg-white/10 backdrop-blur-xl border border-white/15 rounded-2xl p-2 mt-1.5 shadow-xl">
        <BoosterButton
          icon={<Hammer className="w-4 h-4 text-amber-300" />}
          label="Hammer"
          count={profile.boosters.hammer}
          active={activeBooster === 'hammer'}
          disabled={busy || profile.boosters.hammer <= 0}
          onClick={() => setActiveBooster((b) => (b === 'hammer' ? 'none' : 'hammer'))}
        />
        <BoosterButton
          icon={<ArrowLeftRight className="w-4 h-4 text-pink-300" />}
          label="Switch"
          count={profile.boosters.freeSwitch}
          active={activeBooster === 'freeSwitch'}
          disabled={busy || profile.boosters.freeSwitch <= 0}
          onClick={() => setActiveBooster((b) => (b === 'freeSwitch' ? 'none' : 'freeSwitch'))}
        />
        <BoosterButton
          icon={<Zap className="w-4 h-4 text-purple-300" />}
          label="Bomb"
          count={profile.boosters.colorBomb}
          active={activeBooster === 'colorBomb'}
          disabled={busy || profile.boosters.colorBomb <= 0}
          onClick={() => setActiveBooster((b) => (b === 'colorBomb' ? 'none' : 'colorBomb'))}
        />
        <BoosterButton
          icon={<Shuffle className="w-4 h-4 text-cyan-300" />}
          label="Shuffle"
          count={profile.boosters.shuffle}
          active={false}
          disabled={busy || profile.boosters.shuffle <= 0}
          onClick={handleShuffleBooster}
        />
      </footer>
    </main>
  );
}
function BoosterButton({
  icon,
  label,
  count,
  active,
  disabled,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  count: number;
  active: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`relative flex flex-col items-center justify-center py-2 px-1 rounded-xl font-bold text-[11px] transition active:scale-95 ${
        active
          ? 'bg-amber-400 text-indigo-950 ring-2 ring-white'
          : 'bg-white/10 hover:bg-white/20 disabled:opacity-40'
      }`}
    >
      {icon}
      <span className="mt-0.5">{label}</span>
      <span className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-indigo-950 border border-white/30 text-[10px] font-black text-white flex items-center justify-center">
        {count}
      </span>
    </button>
  );
}

function CandySprite({ tile }: { tile: Tile }) {
  // Ingredient (Cherry)
  if (tile.isIngredient) {
    return (
      <div className="w-[82%] h-[82%] rounded-full bg-gradient-to-br from-rose-400 to-red-700 border-2 border-amber-200 shadow-lg flex items-center justify-center animate-pulse">
        <Cherry className="w-5 h-5 text-white drop-shadow" />
      </div>
    );
  }

  // Color Bomb
  if (tile.special === 'color-bomb') {
    return (
      <div
        className={`w-[84%] h-[84%] rounded-full bg-radial from-stone-700 via-amber-950 to-black border-2 border-amber-300 shadow-lg flex items-center justify-center relative transition-transform duration-200 ${
          tile.isMatched ? 'scale-125 opacity-0' : 'scale-100'
        }`}
      >
        <span className="w-1.5 h-1.5 rounded-full bg-rose-400 absolute top-2 left-2.5" />
        <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 absolute top-2 right-2.5" />
        <span className="w-1.5 h-1.5 rounded-full bg-amber-300 absolute bottom-2 left-3" />
        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 absolute bottom-2 right-3" />
        <Sparkles className="w-4 h-4 text-amber-200 animate-spin" />
      </div>
    );
  }

  const theme = CANDY_THEME[tile.color];

  return (
    <div
      className={`w-[80%] h-[80%] bg-gradient-to-br ${theme.gradient} ${theme.shape} border ${theme.border} ${
        theme.glow
      } flex items-center justify-center relative overflow-hidden transition-all duration-200 ${
        tile.isMatched ? 'scale-125 opacity-0' : 'scale-100'
      } ${tile.special === 'wrapped' ? 'ring-2 ring-white ring-offset-1 ring-offset-transparent' : ''}`}
    >
      {/* Glossy Specular Highlight */}
      <div className={`absolute top-1 left-1.5 w-1/2 h-1/4 rounded-full ${theme.shine}`} />

      {/* Horizontal Striped Overlay */}
      {tile.special === 'striped-h' && (
        <div className="absolute inset-0 flex flex-col justify-evenly pointer-events-none">
          <div className="w-full h-1 bg-white/90" />
          <div className="w-full h-1 bg-white/90" />
          <div className="w-full h-1 bg-white/90" />
        </div>
      )}

      {/* Vertical Striped Overlay */}
      {tile.special === 'striped-v' && (
        <div className="absolute inset-0 flex flex-row justify-evenly pointer-events-none">
          <div className="h-full w-1 bg-white/90" />
          <div className="h-full w-1 bg-white/90" />
          <div className="h-full w-1 bg-white/90" />
        </div>
      )}

      {/* Wrapped Candy Inner Core */}
      {tile.special === 'wrapped' && (
        <div className="w-3/5 h-3/5 rounded-lg border-2 border-white bg-white/25 animate-pulse" />
      )}

      {/* Licorice Cage Overlay */}
      {tile.isLocked && (
        <div className="absolute inset-0 bg-slate-950/45 border-2 border-slate-300 rounded-xl flex items-center justify-center">
          <Lock className="w-3.5 h-3.5 text-white drop-shadow" />
        </div>
      )}
    </div>
  );
}
