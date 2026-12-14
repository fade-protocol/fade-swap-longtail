// Fade Swap mark.
// The mark sits on a 16 x 21 pixel grid; each colour is one path so touching blocks render without seams.
import { writeFileSync } from 'node:fs';

const W = '#f2f0eb';
const P = '#7c5cff';
const GRID = [16, 21];

const UNITS = [
  [P, 1, 8, 9, 3], [P, 1, 11, 3, 10], [P, 4, 13, 5, 3], [P, 11, 2, 2, 2], [P, 10, 13, 2, 2], [P, 7, 1, 1, 1], [P, 12, 9, 1, 1],
  [W, 0, 7, 9, 3], [W, 0, 10, 3, 10], [W, 3, 12, 5, 3], [W, 9, 4, 2, 2], [W, 12, 11, 2, 2],
  [W, 8, 0, 1, 1], [W, 12, 8, 1, 1], [W, 15, 4, 1, 1], [W, 8, 16, 1, 1],
];

const paths = [P, W]
  .map((c) => `<path fill="${c}" d="${UNITS.filter((u) => u[0] === c).map(([, x, y, w, h]) => `M${x} ${y}h${w}v${h}h${-w}z`).join('')}"/>`)
  .join('');

const bare = () =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${GRID[0] * 1.5}" height="${GRID[1] * 1.5}" viewBox="0 0 ${GRID[0]} ${GRID[1]}">${paths}</svg>\n`;

const icon = ({ size, radius, border, markHeight }) => {
  const scale = markHeight / GRID[1];
  const ox = (size - GRID[0] * scale) / 2;
  const oy = (size - markHeight) / 2;
  const b = border / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect x="${b}" y="${b}" width="${size - border}" height="${size - border}" rx="${radius - b}" fill="#1c1436" stroke="#2a2833" stroke-width="${border}"/><g transform="translate(${+ox.toFixed(4)} ${oy}) scale(${+scale.toFixed(6)})">${paths}</g></svg>\n`;
};

writeFileSync(new URL('../public/fade-mark.svg', import.meta.url), bare());
writeFileSync(new URL('../public/favicon.svg', import.meta.url), icon({ size: 32, radius: 7.04, border: 1, markHeight: 24 }));
// The app icon keeps only the pair (Figma node 2184:3359): a 26 px white square and a violet one, diagonal, on 128 px.
const appIcon = ({ size, radius, border, unit }) => {
  const o = (size - unit * 2) / 2;
  const b = border / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect x="${b}" y="${b}" width="${size - border}" height="${size - border}" rx="${radius - b}" fill="#1c1436" stroke="#2a2833" stroke-width="${border}"/><rect x="${o}" y="${o}" width="${unit}" height="${unit}" fill="${W}"/><rect x="${o + unit}" y="${o + unit}" width="${unit}" height="${unit}" fill="${P}"/></svg>\n`;
};

writeFileSync(new URL('./app-icon.svg', import.meta.url), appIcon({ size: 128, radius: 28.16, border: 2, unit: 26 }));
