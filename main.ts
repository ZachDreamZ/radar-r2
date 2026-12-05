// Undervisited Radar - Round 2 Entry
// Node 22.18+ TypeScript (no compilation), standard library only

import * as fs from 'fs';
import * as path from 'path';

// --- Constants ---
const VISITS_CEILING = 25000;
const SPIKE_RATIO = 2.5;
const DECAY_FLOOR = 0.6;
const L3_FLOOR = 200;
const R_GEOM_SWITCH = 1.0001;
const TARGET_VISITS = 100000;
const HORIZON = 30;
const MARGIN_FLOOR = -20000;
const DRIFT_GATE = 0.07;
const QUIET_MAX = 0.26;
const NORMAL_MAX = 0.46;
const NOTCH_LOW = 0.285;
const NOTCH_HIGH = 0.309;

type BandType = 'QUIET' | 'NORMAL' | 'NOTCH' | 'VIRAL';

interface BandConfig {
  k: number;
  rMin: number;
  favMin: number;
}

const BANDS: Record<BandType, BandConfig> = {
  QUIET:   { k: 2,  rMin: 1.05, favMin: 0.045 },
  NORMAL:  { k: 6,  rMin: 1.05, favMin: 0.045 },
  NOTCH:   { k: 6,  rMin: 1.05, favMin: 0.035 },
  VIRAL:   { k: 10, rMin: 1.03, favMin: 0.03  }
};

interface Game {
  id: string | number;
  name: string;
  creator: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
}

interface Input {
  snapshot_date: string;
  games: Game[];
}

// --- Helpers ---

function geometricMean(values: number[]): number {
  if (values.length === 0) return 1;
  const sumLog = values.reduce((acc, v) => acc + Math.log(v), 0);
  return Math.exp(sumLog / values.length);
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function selectBand(drift: number): BandType | null {
  if (isNaN(drift)) return 'VIRAL';
  if (drift < DRIFT_GATE) return null;
  if (drift < QUIET_MAX) return 'QUIET';
  if (drift < NORMAL_MAX) {
    if (drift >= NOTCH_LOW && drift < NOTCH_HIGH) return 'NOTCH';
    return 'NORMAL';
  }
  return 'VIRAL';
}

// --- Validation Pipeline ---

function validatePopulation(game: Game): boolean {
  return game.visits > 0 && game.visits < VISITS_CEILING;
}

function validateSpike(game: Game): boolean {
  const series = game.daily_visits;
  if (series.length < 2) return true;
  const prev = series[series.length - 2];
  const last = series[series.length - 1];
  if (prev > 0 && last / prev > SPIKE_RATIO) return false;
  return true;
}

function validateDecay(game: Game): boolean {
  const series = game.daily_visits;
  if (series.length === 0) return false;
  const last = series[series.length - 1];
  const windowStart = Math.max(0, series.length - 5);
  const window = series.slice(windowStart);
  const maxLast5 = Math.max(...window);
  if (maxLast5 === 0) return false;
  return last >= DECAY_FLOOR * maxLast5;
}

function validateFavorites(game: Game, favMin: number): boolean {
  if (game.visits <= 0) return false;
  return game.favorites / game.visits >= favMin;
}

function validateGrowth(game: Game, rMin: number): boolean {
  const series = game.daily_visits;
  if (series.length < 2) return false;
  
  const start = Math.max(0, series.length - 7);
  const ratios: number[] = [];
  
  for (let i = start; i < series.length - 1; i++) {
    const curr = series[i];
    const next = series[i + 1];
    if (curr > 0 && next > 0) {
      const ratio = next / curr;
      ratios.push(clamp(ratio, 0.5, 2.0));
    }
  }
  
  if (ratios.length === 0) return true;
  const r7 = geometricMean(ratios);
  return r7 >= rMin;
}

function validate3DayMean(game: Game): boolean {
  const series = game.daily_visits;
  if (series.length < 3) return false;
  const last3 = series.slice(-3);
  return mean(last3) >= L3_FLOOR;
}

function validateMargin(game: Game, rMin: number): boolean {
  const series = game.daily_visits;
  if (series.length < 3) return false;
  
  const last3 = series.slice(-3);
  const l3 = mean(last3);
  
  // r7 computation for margin calculation
  const start = Math.max(0, series.length - 7);
  const ratios: number[] = [];
  for (let i = start; i < series.length - 1; i++) {
    const curr = series[i];
    const next = series[i + 1];
    if (curr > 0 && next > 0) {
      const ratio = next / curr;
      ratios.push(clamp(ratio, 0.5, 2.0));
    }
  }
  
  const r7 = ratios.length === 0 ? 1 : geometricMean(ratios);
  const r = clamp(r7, R_GEOM_SWITCH, 1.1);
  
  let project: number;
  if (r <= R_GEOM_SWITCH) {
    project = l3 * HORIZON;
  } else {
    project = l3 * ((Math.pow(r, HORIZON) - 1) / (r - 1));
  }
  
  const margin = game.visits + project - TARGET_VISITS;
  return margin >= MARGIN_FLOOR;
}

function processGame(game: Game, config: BandConfig): boolean {
  if (!validatePopulation(game)) return false;
  if (!validateSpike(game)) return false;
  if (!validateDecay(game)) return false;
  if (!validateFavorites(game, config.favMin)) return false;
  if (!validateGrowth(game, config.rMin)) return false;
  if (!validate3DayMean(game)) return false;
  if (!validateMargin(game, config.rMin)) return false;
  return true;
}

// --- Drift Calculation ---

function calculateDrift(games: Game[]): number {
  if (games.length === 0 || games[0].daily_visits.length === 0) {
    return NaN;
  }
  
  const width = games[0].daily_visits.length;
  const daySums: number[] = new Array(width).fill(0);
  
  for (const game of games) {
    for (let i = 0; i < width; i++) {
      daySums[i] += game.daily_visits[i] ?? 0;
    }
  }
  
  if (daySums.length < 3) {
    return NaN;
  }
  
  const first3 = daySums.slice(0, 3);
  const last3 = daySums.slice(-3);
  const meanFirst = mean(first3);
  const meanLast = mean(last3);
  
  if (meanFirst === 0) return NaN;
  return meanLast / meanFirst - 1;
}

// --- IO ---

function readDirSync(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function readTextFileSync(path: string): string {
  try {
    return fs.readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

function writeTextFileSync(path: string, content: string): void {
  try {
    fs.writeFileSync(path, content);
  } catch {
    // Ignore write errors
  }
}

function mkdirSync(path: string, options?: { recursive?: boolean }): void {
  try {
    fs.mkdirSync(path, options);
  } catch {
    // Ignore if exists
  }
}

// --- Main ---

function main() {
  const args = process.argv.slice(2);
  const inputDir = args[0] || '/input';
  const outputDir = args[1] || '/output';
  
  // Create output directory recursively
  mkdirSync(outputDir, { recursive: true });
  
  // Read all .in files
  const inputEntries: { id: string; data: Input }[] = [];
  
  try {
    const entries = readDirSync(inputDir);
    for (const entry of entries) {
      if (entry.endsWith('.in')) {
        const id = entry.slice(0, -3);
        const content = readTextFileSync(path.join(inputDir, entry));
        const data = JSON.parse(content) as Input;
        inputEntries.push({ id, data });
      }
    }
  } catch (e) {
    // If directory doesn't exist or other error, exit 0
    process.exit(0);
  }
  
  // Process each input
  for (const { id, data } of inputEntries) {
    const games = data.games;
    
    // Calculate drift
    const drift = calculateDrift(games);
    const band = selectBand(drift);
    
    if (band === null) {
      // Write empty result
      writeTextFileSync(
        path.join(outputDir, `${id}.out`),
        JSON.stringify({ ranked: [] }) + '\n'
      );
      continue;
    }
    
    const config = BANDS[band];
    const seenIds = new Set<string | number>();
    const candidates: Game[] = [];
    
    // Filter and validate games
    for (const game of games) {
      // Duplicate id check
      if (seenIds.has(game.id)) continue;
      seenIds.add(game.id);
      
      if (processGame(game, config)) {
        candidates.push(game);
      }
    }
    
    // Sort by margin descending, then id ascending (as string)
    candidates.sort((a, b) => {
      // Compute margins for sorting
      const calcMargin = (g: Game): number => {
        const series = g.daily_visits;
        const last3 = series.slice(-3);
        const l3 = mean(last3);
        
        const start = Math.max(0, series.length - 7);
        const ratios: number[] = [];
        for (let i = start; i < series.length - 1; i++) {
          const curr = series[i];
          const next = series[i + 1];
          if (curr > 0 && next > 0) {
            const ratio = next / curr;
            ratios.push(clamp(ratio, 0.5, 2.0));
          }
        }
        
        const r7 = ratios.length === 0 ? 1 : geometricMean(ratios);
        const r = clamp(r7, R_GEOM_SWITCH, 1.1);
        
        let project: number;
        if (r <= R_GEOM_SWITCH) {
          project = l3 * HORIZON;
        } else {
          project = l3 * ((Math.pow(r, HORIZON) - 1) / (r - 1));
        }
        
        return g.visits + project - TARGET_VISITS;
      };
      
      const marginA = calcMargin(a);
      const marginB = calcMargin(b);
      
      if (marginB !== marginA) {
        return marginB - marginA; // Descending
      }
      return String(a.id).localeCompare(String(b.id)); // Ascending string
    });
    
    // Take top-k
    const ranked = candidates.slice(0, config.k).map(g => g.id);
    
    // Write output
    writeTextFileSync(
      path.join(outputDir, `${id}.out`),
      JSON.stringify({ ranked }) + '\n'
    );
  }
  
  process.exit(0);
}

main();
