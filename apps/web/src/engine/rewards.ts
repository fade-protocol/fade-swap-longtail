import { oddsOf, tableFor } from './entryPlan';

export type ShapeId = 'tenth' | 'quarter' | 'half' | 'full';

export interface Shape {
  id: ShapeId;
  label: string;
  longLabel: string;
  share: number;
}

export const SHAPES: readonly Shape[] = [
  { id: 'tenth', label: '10%', longLabel: '10% back', share: 0.1 },
  { id: 'quarter', label: '25%', longLabel: '25% back', share: 0.25 },
  { id: 'half', label: '50%', longLabel: '50% back', share: 0.5 },
  { id: 'full', label: '100%', longLabel: '100% back', share: 1 },
];

/** The entry's cost as a share of the swap. */
export const COST_RATE = 0.01;
/** The simulated engine's largest reward; the devnet engine reads its limits from the vault. */
export const REWARD_CAP_USDC = 500;

export const shapeById = (id: ShapeId): Shape => SHAPES.find((s) => s.id === id) ?? SHAPES[1];

/** "1 in N" of the shape's reward table at the base tier (entryPlan.ts); a quote's offers carry the buyer's own. */
export const oddsFor = (shape: Shape): number => oddsOf(tableFor(shape));

export const rewardFor = (usd: number, shape: Shape): number => usd * shape.share;

// Points are ten per USDC of potential reward played, a whole number rounded up in the buyer's favour.
export const POINTS_PER_USDC = 10;
export const pointsFor = (usd: number, shape: Shape): number => Math.ceil(Math.round(rewardFor(usd, shape) * POINTS_PER_USDC * 1e6) / 1e6);

