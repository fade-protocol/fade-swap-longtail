import qrcode from 'qrcode-generator';
import { SHOW_POINTS } from '../features';
import { money, oddsText } from '../format';
import { shapeById, type ShapeId } from '../engine/rewards';
import { pointsText } from '../engine/points';

export interface ShareCardData {
  rewardUsdc: number;
  /** The entry's points from Fade's index ("2.00"), null where there are none. */
  points: string | null;
  swapUsd: number;
  shape: ShapeId;
  odds: number;
  proofUrl: string | null;
  at: number;
}

const W = 1200;
const H = 675;
const PAD = 72;
const BG = '#0c0a12';
const TEXT = '#f2f0eb';
const MUTED = '#a7a2b6';
const FAINT = '#6f6a80';
const ACCENT = '#7c5cff';
const POSITIVE = '#6fe3b4';
const ACCENT_TEXT = '#a996ff';
const QR_SIZE = 236;
const QR_PANEL = 276;

const FONTS = ['700 48px Poppins', '500 40px Inter', '400 30px Inter', '500 120px "Roboto Mono"', '500 24px "Roboto Mono"'];

const txSignature = (proofUrl: string | null): string | null => {
  const match = proofUrl?.match(/\/tx\/([1-9A-HJ-NP-Za-km-z]{32,90})$/);
  return match ? match[1] : null;
};

const drawWordmark = (ctx: CanvasRenderingContext2D, x: number, y: number, size: number) => {
  ctx.font = `700 ${size}px Poppins`;
  ctx.textBaseline = 'top';
  ctx.fillStyle = TEXT;
  ctx.fillText('FADE', x, y);
  const pairX = x + size * 2.6;
  const cell = size * 0.2174;
  const caps = ctx.measureText('FADE');
  const capsCenter = y + (caps.actualBoundingBoxDescent - caps.actualBoundingBoxAscent) / 2;
  const pairY = capsCenter - cell;
  ctx.fillRect(pairX, pairY, cell, cell);
  ctx.fillStyle = ACCENT;
  ctx.fillRect(pairX + cell, pairY + cell, cell, cell);
  ctx.fillText('SWAP', pairX + cell * 2 + size * 0.1, y);
};

const fitFont = (ctx: CanvasRenderingContext2D, text: string, family: string, max: number, width: number) => {
  let size = max;
  ctx.font = `${family.replace('{size}', String(size))}`;
  while (ctx.measureText(text).width > width && size > 40) {
    size -= 4;
    ctx.font = `${family.replace('{size}', String(size))}`;
  }
};

const drawQr = (ctx: CanvasRenderingContext2D, url: string, x: number, y: number) => {
  ctx.fillStyle = TEXT;
  ctx.beginPath();
  ctx.roundRect(x, y, QR_PANEL, QR_PANEL, 20);
  ctx.fill();
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  const count = qr.getModuleCount();
  const cell = Math.floor(QR_SIZE / count);
  const offset = (QR_PANEL - cell * count) / 2;
  ctx.fillStyle = BG;
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c)) ctx.fillRect(x + offset + c * cell, y + offset + r * cell, cell, cell);
    }
  }
};

export const renderShareCard = async (result: ShareCardData): Promise<Blob> => {
  await Promise.all(FONTS.map((f) => document.fonts.load(f)));
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is not available');

  ctx.fillStyle = BG;
  ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(W - 160, 80, 0, W - 160, 80, 620);
  glow.addColorStop(0, 'rgba(124, 92, 255, 0.28)');
  glow.addColorStop(1, 'rgba(124, 92, 255, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  drawWordmark(ctx, PAD, PAD - 8, 48);

  const proof = result.proofUrl;
  const textWidth = (proof ? W - PAD * 2 - QR_PANEL - 56 : W - PAD * 2);
  const shape = shapeById(result.shape);

  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = TEXT;
  ctx.font = '500 40px Inter';
  // without points (a mainnet build), a card is only made for a swap that came back
  const cameBack = !SHOW_POINTS || result.rewardUsdc > 0 || result.points === null;
  ctx.fillText(cameBack ? 'My swap was rewarded' : 'My swap earned', PAD, 268);

  const amount = cameBack ? `+${money(result.rewardUsdc)} USDC` : `+${pointsText(result.points ?? '0.00')} points`;
  ctx.fillStyle = cameBack ? POSITIVE : ACCENT_TEXT;
  fitFont(ctx, amount, '500 {size}px "Roboto Mono"', 120, textWidth);
  ctx.fillText(amount, PAD - 4, 394);

  ctx.fillStyle = MUTED;
  ctx.font = '400 30px Inter';
  ctx.fillText(`on a ${money(result.swapUsd)} USD swap`, PAD, 460);
  ctx.fillText(`${shape.longLabel}, 1 in ${oddsText(result.odds)}`, PAD, 504);

  const date = new Date(result.at).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' });
  const sig = txSignature(proof);
  ctx.fillStyle = FAINT;
  ctx.font = '500 24px "Roboto Mono"';
  ctx.fillText(sig ? `${date} · tx ${sig.slice(0, 6)}…${sig.slice(-6)}` : date, PAD, H - PAD);

  if (proof) {
    const qrX = W - PAD - QR_PANEL;
    const qrY = (H - QR_PANEL) / 2 - 18;
    drawQr(ctx, proof, qrX, qrY);
    ctx.fillStyle = MUTED;
    ctx.font = '400 24px Inter';
    ctx.textAlign = 'center';
    ctx.fillText('Scan to verify on chain', qrX + QR_PANEL / 2, qrY + QR_PANEL + 44);
    ctx.textAlign = 'start';
  }

  ctx.fillStyle = FAINT;
  ctx.font = '400 24px Inter';
  ctx.textAlign = 'right';
  ctx.fillText('Rewards by Fade', W - PAD, H - PAD);

  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not create the image'))), 'image/png'));
};
