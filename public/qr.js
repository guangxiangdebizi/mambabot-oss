// A small QR encoder (ISO/IEC 18004): bytes, error correction L, versions 1–6 (up to 134 bytes),
// enough for an otpauth:// address. Drawn here so the secret never leaves the page.
const TOTAL = [26, 44, 70, 100, 134, 172]; // codewords per version
const ECC = [7, 10, 15, 20, 26, 18]; // error correction codewords per block
const BLOCKS = [1, 1, 1, 1, 1, 2];

function gfMul(a, b) {
  let r = 0;
  for (let i = 7; i >= 0; i -= 1) r = (r << 1) ^ ((r >> 7) * 0x11d) ^ (((b >> i) & 1) * a);
  return r;
}

function eccOf(data, degree) {
  const gen = Array(degree).fill(0);
  gen[degree - 1] = 1;
  for (let i = 0, root = 1; i < degree; i += 1, root = gfMul(root, 2)) {
    for (let j = 0; j < degree; j += 1) gen[j] = gfMul(gen[j], root) ^ (gen[j + 1] || 0);
  }
  const rem = Array(degree).fill(0);
  for (const b of data) {
    const f = b ^ rem.shift();
    rem.push(0);
    gen.forEach((g, i) => { rem[i] ^= gfMul(g, f); });
  }
  return rem;
}

function codewords(bytes, v) {
  const blocks = BLOCKS[v - 1];
  const capacity = TOTAL[v - 1] - ECC[v - 1] * blocks;
  const bits = [];
  const put = (n, len) => { for (let i = len - 1; i >= 0; i -= 1) bits.push((n >> i) & 1); };
  put(4, 4);
  put(bytes.length, 8);
  bytes.forEach((b) => put(b, 8));
  put(0, Math.min(4, capacity * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);
  const size = capacity / blocks;
  const parts = Array.from({ length: blocks }, (_, i) => data.slice(i * size, (i + 1) * size));
  const eccs = parts.map((p) => eccOf(p, ECC[v - 1]));
  const weave = (rows) => rows[0].flatMap((_, i) => rows.map((r) => r[i]));
  return [...weave(parts), ...weave(eccs)];
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** Rows of booleans (true = dark), without the quiet zone. */
export function qrMatrix(text) {
  const bytes = [...new TextEncoder().encode(text)];
  const v = TOTAL.findIndex((t, i) => bytes.length + 2 <= t - ECC[i] * BLOCKS[i]) + 1;
  if (!v) throw new Error('内容太长，无法生成二维码');
  const n = 17 + 4 * v;
  const grid = Array.from({ length: n }, () => Array(n).fill(null)); // null = free for data
  const square = (cx, cy, r, dark) => {
    for (let y = cy - r; y <= cy + r; y += 1) for (let x = cx - r; x <= cx + r; x += 1) {
      if (x >= 0 && y >= 0 && x < n && y < n) grid[y][x] = dark(Math.max(Math.abs(x - cx), Math.abs(y - cy)));
    }
  };
  for (let i = 0; i < n; i += 1) { grid[6][i] = i % 2 === 0; grid[i][6] = i % 2 === 0; }
  for (const [x, y] of [[3, 3], [n - 4, 3], [3, n - 4]]) square(x, y, 4, (d) => d !== 2 && d !== 4);
  if (v > 1) square(n - 7, n - 7, 2, (d) => d !== 1);

  const format = (mask) => {
    const d = (1 << 3) | mask; // 1 = level L
    let rem = d;
    for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
    const f = ((d << 10) | rem) ^ 0x5412;
    const bit = (i) => ((f >> i) & 1) === 1;
    for (let i = 0; i < 6; i += 1) grid[i][8] = bit(i);
    grid[7][8] = bit(6); grid[8][8] = bit(7); grid[8][7] = bit(8);
    for (let i = 9; i < 15; i += 1) grid[8][14 - i] = bit(i);
    for (let i = 0; i < 8; i += 1) grid[8][n - 1 - i] = bit(i);
    for (let i = 8; i < 15; i += 1) grid[n - 15 + i][8] = bit(i);
    grid[n - 8][8] = true;
  };
  format(0);

  const free = [];
  for (let right = n - 1, up = true; right > 0; right -= 2, up = !up) {
    if (right === 6) right = 5;
    for (let i = 0; i < n; i += 1) for (const x of [right, right - 1]) {
      const y = up ? n - 1 - i : i;
      if (grid[y][x] === null) free.push([x, y]);
    }
  }
  const bits = codewords(bytes, v).flatMap((c) => Array.from({ length: 8 }, (_, i) => (c >> (7 - i)) & 1));
  const apply = (mask) => {
    format(mask);
    free.forEach(([x, y], i) => { grid[y][x] = Boolean(bits[i]) !== MASKS[mask](x, y); });
  };
  // The mask with the fewest long runs and solid blocks reads best.
  const penalty = () => {
    let score = 0;
    for (let y = 0; y < n; y += 1) for (let x = 0; x < n; x += 1) {
      if (x > 3 && [1, 2, 3, 4].every((k) => grid[y][x - k] === grid[y][x])) score += 1;
      if (y > 3 && [1, 2, 3, 4].every((k) => grid[y - k][x] === grid[y][x])) score += 1;
      if (x && y && grid[y][x] === grid[y - 1][x] && grid[y][x] === grid[y][x - 1] && grid[y][x] === grid[y - 1][x - 1]) score += 3;
    }
    return score;
  };
  let best = 0;
  let least = Infinity;
  MASKS.forEach((_, m) => { apply(m); const p = penalty(); if (p < least) { least = p; best = m; } });
  apply(best);
  return grid;
}

export function qrSvg(text, label) {
  const m = qrMatrix(text);
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  const size = m.length + 8;
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  svg.setAttribute('class', 'tf-qr');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', m.flatMap((row, y) => row.map((on, x) => (on ? `M${x + 4} ${y + 4}h1v1h-1z` : ''))).join(''));
  svg.append(path);
  return svg;
}
