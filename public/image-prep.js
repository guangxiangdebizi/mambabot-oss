// Makes a picture smaller before it is uploaded. Models look at images at up to about 2,000
// pixels a side, so the rest of a phone photo or a 4K screenshot only costs upload time.

const LONG_EDGE = 2048;
const SHORT_EDGE = 1080; // a long screenshot keeps at least this width, or its text is unreadable
const LONG_SHAPE = 2.2; // ... when it is this many times as long as wide
const MAX_PIXELS = 16e6; // canvases larger than this fail on phones
const SMALL_ENOUGH = 200 * 1024;
const WORTH_IT = 0.9; // only what saves at least a tenth
const QUALITY = 0.85;

const TYPES = /^image\/(png|jpeg|webp|bmp|heic|heif|avif)$/;
// What a model accepts as a picture; anything else is converted even when that saves nothing.
const FINAL = /^image\/(png|jpeg|webp)$/;

/** Whether to try, and the size to draw the picture at. */
export function planImage({ width, height }) {
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  let scale = Math.min(1, LONG_EDGE / long);
  if (long / short > LONG_SHAPE) scale = Math.max(scale, Math.min(1, SHORT_EDGE / short));
  scale = Math.min(scale, Math.sqrt(MAX_PIXELS / (width * height)));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

export const wantsPrep = ({ type, size }) => TYPES.test(type) && (size > SMALL_ENOUGH || !FINAL.test(type));

/** The smaller version, unless it is not really smaller. */
export const worthIt = (original, made) => made.size < original.size * WORTH_IT || !FINAL.test(original.type);

/** An animated PNG or WebP: redrawing it would keep only the first frame. */
export function isAnimated(bytes) {
  const text = Array.from(bytes.subarray(0, 4096), (b) => String.fromCharCode(b)).join('');
  if (text.startsWith('\x89PNG')) {
    const at = text.indexOf('acTL');
    return at > 0 && (text.indexOf('IDAT') < 0 || at < text.indexOf('IDAT'));
  }
  return text.startsWith('RIFF') && text.slice(8, 16) === 'WEBPVP8X' && Boolean(bytes[20] & 2);
}

const EXT = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png' };
export const renamed = (name, type) => `${String(name || 'image').replace(/\.[^.]*$/, '') || 'image'}.${EXT[type] || 'img'}`;

const encode = (canvas, type) => new Promise((resolve) => { canvas.toBlob(resolve, type, QUALITY); });

/** → { file, name } to upload instead of `file`, or null to upload it as it is. */
export async function prepareImage(file, name = file.name) {
  if (!wantsPrep(file)) return null;
  let bitmap = null;
  try {
    if (isAnimated(new Uint8Array(await file.slice(0, 4096).arrayBuffer()))) return null;
    bitmap = await createImageBitmap(file);
    const size = planImage(bitmap);
    const canvas = Object.assign(document.createElement('canvas'), size);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, size.width, size.height);
    let blob = await encode(canvas, 'image/webp');
    if (blob?.type !== 'image/webp') {
      // This browser cannot write WebP: JPEG, which knows no transparency.
      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, size.width, size.height);
      blob = await encode(canvas, 'image/jpeg');
    }
    canvas.width = 0;
    if (!blob || !EXT[blob.type] || !worthIt(file, blob)) return null;
    return { file: blob, name: renamed(name, blob.type) };
  } catch {
    return null; // this browser cannot read it
  } finally {
    bitmap?.close();
  }
}
