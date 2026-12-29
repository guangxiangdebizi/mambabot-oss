import { promisify } from 'node:util';
import { inflateRaw, inflateRawSync } from 'node:zlib';

// Just enough of the ZIP format to read Office files (docx/xlsx/pptx) for previews: the
// central directory, stored and deflated entries. No zip64, no encryption, no writing.
// Every inflate is capped, so a crafted archive cannot blow up memory.

export class ZipError extends Error {}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_TAIL = 22 + 0xffff; // end record and the longest possible ZIP comment

function directoryInfo(buf, size, maxEntries) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - MAX_TAIL); i -= 1) {
    if (buf.readUInt32LE(i) === EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new ZipError('不是有效的压缩包');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const offset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || offset === 0xffffffff) throw new ZipError('不支持 zip64 格式');
  if (count > maxEntries) throw new ZipError('压缩包里的文件太多');
  if (offset + cdSize > size) throw new ZipError('压缩包已损坏');
  return { count, offset, cdSize };
}

function directoryEntries(buf, count) {
  const entries = new Map();
  let p = 0;
  for (let n = 0; n < count; n += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL) throw new ZipError('压缩包已损坏');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    if (p + 46 + nameLen + extraLen + commentLen > buf.length) throw new ZipError('压缩包已损坏');
    const name = buf.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen).replace(/\\/g, '/');
    if (!name.endsWith('/')) entries.set(name, { name, method, compSize, size, offset, flags });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Map of entry name -> { name, method, compSize, size, offset, flags }. */
export function readZip(buf, { maxEntries = 10000 } = {}) {
  if (!Buffer.isBuffer(buf)) throw new ZipError('不是有效的压缩包');
  const { offset, cdSize, count } = directoryInfo(buf, buf.length, maxEntries);
  return directoryEntries(buf.subarray(offset, offset + cdSize), count);
}

const MAX_ENTRY = 32 * 1024 * 1024;

function localOffset(entry, size) {
  if (!entry) throw new ZipError('压缩包里没有这个文件');
  if (entry.flags & 1) throw new ZipError('压缩包已加密');
  if (entry.offset + 30 > size) throw new ZipError('压缩包已损坏');
  return entry.offset;
}

/** Check the range before allocating memory for the payload. */
function entryStart(local, entry, size, maxBytes) {
  if (local.readUInt32LE(0) !== LOCAL) throw new ZipError('压缩包已损坏');
  const start = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  if (start + entry.compSize > size) throw new ZipError('压缩包已损坏');
  if (entry.method === 0 && entry.compSize > maxBytes) throw new ZipError('文件内容过大，无法预览');
  if (entry.method !== 0 && entry.method !== 8) throw new ZipError('不支持的压缩方式');
  return start;
}

function rawEntry(buf, entry, maxBytes) {
  const p = localOffset(entry, buf.length);
  const start = entryStart(buf.subarray(p, p + 30), entry, buf.length, maxBytes);
  return buf.subarray(start, start + entry.compSize);
}

const broken = (err) => new ZipError(err.code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError ? '文件内容过大，无法预览' : '压缩包已损坏');

/** The bytes of one entry, at most `maxBytes` once inflated. */
export function entryData(buf, entry, maxBytes = MAX_ENTRY) {
  const raw = rawEntry(buf, entry, maxBytes);
  try {
    return entry.method === 8 ? inflateRawSync(raw, { maxOutputLength: maxBytes }) : raw;
  } catch (err) {
    throw broken(err);
  }
}

const inflate = promisify(inflateRaw);
function unpack(raw, entry, maxBytes) {
  return entry.method === 8 ? inflate(raw, { maxOutputLength: maxBytes }).catch((err) => { throw broken(err); }) : raw;
}

/** The same without holding up the server. */
export async function entryDataAsync(buf, entry, maxBytes = MAX_ENTRY) {
  return unpack(rawEntry(buf, entry, maxBytes), entry, maxBytes);
}

async function readAt(file, offset, length) {
  const data = Buffer.allocUnsafe(length);
  for (let done = 0; done < length;) {
    const { bytesRead } = await file.read(data, done, length - done, offset + done);
    if (!bytesRead) throw new ZipError('压缩包已损坏');
    done += bytesRead;
  }
  return data;
}

/** For a single image, read only the ZIP tail, directory and requested entry.
 *  The caller holds one file handle throughout, even if the path is replaced. */
export async function openZip(source, { maxEntries = 10000 } = {}) {
  if (Buffer.isBuffer(source)) {
    return { entries: readZip(source, { maxEntries }), data: (entry, limit) => entryDataAsync(source, entry, limit) };
  }
  const { file, size } = source;
  const from = Math.max(0, size - MAX_TAIL);
  const tail = await readAt(file, from, size - from);
  const { count, offset, cdSize } = directoryInfo(tail, size, maxEntries);
  const read = (at, len) => (at >= from ? tail.subarray(at - from, at - from + len) : readAt(file, at, len));
  const entries = directoryEntries(await read(offset, cdSize), count);
  async function data(entry, maxBytes = MAX_ENTRY) {
    const p = localOffset(entry, size);
    const start = entryStart(await read(p, 30), entry, size, maxBytes);
    return unpack(await read(start, entry.compSize), entry, maxBytes);
  }
  return { entries, data };
}

/** Text of an entry (UTF-8, BOM stripped), or null when the archive has no such entry. */
export function entryText(buf, entries, name, maxBytes) {
  const e = entries.get(name);
  if (!e) return null;
  return entryData(buf, e, maxBytes).toString('utf8').replace(/^﻿/, '');
}
