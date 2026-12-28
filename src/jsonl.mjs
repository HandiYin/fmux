import fs from 'node:fs';

// Read a UTF-8 byte range from a file without loading the entire file into memory.
export function readFileSlice(file, start, length) {
  if (length <= 0) return '';
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const n = fs.readSync(fd, buf, 0, length, start);
    return buf.toString('utf8', 0, n);
  } finally {
    fs.closeSync(fd);
  }
}

// Read up to the last `maxBytes` of a line-oriented file with exact UTF-8 byte offset metadata,
// discarding a partial leading line (and its trailing LF) when truncated.
// Returns null if the file cannot be read.
export function readTailSliceWithMeta(file, maxBytes) {
  let size;
  try {
    size = fs.statSync(file).size;
  } catch {
    return null;
  }
  const start = Math.max(0, size - maxBytes);
  const length = size - start;
  let rawBuf = Buffer.alloc(0);
  let prevByteIsLf = false;
  if (length > 0) {
    const fd = fs.openSync(file, 'r');
    try {
      if (start > 0) {
        const prev = Buffer.alloc(1);
        const pn = fs.readSync(fd, prev, 0, 1, start - 1);
        prevByteIsLf = pn === 1 && prev[0] === 0x0a;
      }
      const buf = Buffer.alloc(length);
      const n = fs.readSync(fd, buf, 0, length, start);
      rawBuf = n === buf.length ? buf : buf.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
  }
  let bodyBuf = rawBuf;
  let baseByteOffset = start;
  if (start > 0 && !prevByteIsLf) {
    const nlIdx = rawBuf.indexOf(0x0a);
    if (nlIdx < 0) {
      bodyBuf = Buffer.alloc(0);
      baseByteOffset = size;
    } else {
      bodyBuf = rawBuf.subarray(nlIdx + 1);
      baseByteOffset = start + nlIdx + 1;
    }
  }
  return {
    text: bodyBuf.toString('utf8'),
    bodyBuf,
    baseByteOffset,
    truncatedByBytes: start > 0,
    fileSize: size,
  };
}

// Read up to the last `maxBytes` of a line-oriented file, discarding a partial leading line.
// Returns null if the file cannot be read.
export function readTailSlice(file, maxBytes) {
  const meta = readTailSliceWithMeta(file, maxBytes);
  return meta ? meta.text : null;
}

// Parse complete JSON objects from a raw UTF-8 Buffer, recording each line's exact file byte offset.
export function parseJsonLinesWithOffsets(buf, baseByteOffset = 0) {
  if (!buf) return [];
  const rawBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  const out = [];
  let pos = 0;
  while (pos < rawBuf.length) {
    const nl = rawBuf.indexOf(0x0a, pos);
    const end = nl < 0 ? rawBuf.length : nl;
    const trimmed = rawBuf.subarray(pos, end).toString('utf8').trim();
    if (trimmed) {
      try {
        out.push({ raw: JSON.parse(trimmed), byteOffset: baseByteOffset + pos });
      } catch {
        // ignore partial or malformed lines
      }
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  return out;
}

// Parse complete JSON objects from newline-delimited text, skipping blank or partial lines.
export function parseJsonLines(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // ignore partial or malformed lines
    }
  }
  return out;
}

// Read and parse only the first JSONL line of a file.
export function readFirstJsonLine(file, maxBytes = 64 * 1024) {
  try {
    const head = readFileSlice(file, 0, maxBytes);
    const first = head.split('\n')[0];
    return first ? JSON.parse(first) : null;
  } catch {
    return null;
  }
}
