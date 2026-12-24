import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { hashRawLine } from "../session-parser.ts";

export interface ScannedRawRecord {
  rec: unknown;
  byteOffset: number;
  byteLength: number;
  lineHash: string;
}

export function scanRawJsonlFile(filePath: string): {
  records: ScannedRawRecord[];
  syncedByteOffset: number;
  hasTrailingPartialLine: boolean;
  malformedInteriorLines: number;
} {
  const buf = readFileSync(filePath);
  const records: ScannedRawRecord[] = [];
  let syncedByteOffset = 0;
  let hasTrailingPartialLine = false;
  let malformedInteriorLines = 0;
  let pos = 0;
  while (pos < buf.length) {
    const lineStart = pos;
    const nlIndex = buf.indexOf(0x0a, pos);
    const hasNewline = nlIndex !== -1;
    const rawEnd = hasNewline ? nlIndex : buf.length;
    const contentEnd =
      rawEnd > lineStart && buf[rawEnd - 1] === 0x0d ? rawEnd - 1 : rawEnd;
    const nextPos = hasNewline ? nlIndex + 1 : buf.length;
    pos = nextPos;
    if (contentEnd <= lineStart) continue;
    const rawLine = buf.subarray(lineStart, contentEnd).toString("utf8");
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let rec: unknown;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      const hasLaterContent =
        buf.subarray(nextPos).toString("utf8").trim().length > 0;
      if (hasLaterContent) malformedInteriorLines++;
      else hasTrailingPartialLine = true;
      continue;
    }
    syncedByteOffset = nextPos;
    records.push({
      rec,
      byteOffset: lineStart,
      byteLength: contentEnd - lineStart,
      lineHash: hashRawLine(trimmed),
    });
  }
  return {
    records,
    syncedByteOffset,
    hasTrailingPartialLine,
    malformedInteriorLines,
  };
}

export function readHeadLines(
  filePath: string,
  maxLines: number,
  maxBytes = 1024 * 1024,
): unknown[] {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(8192);
    while (total < maxBytes) {
      let n = 0;
      try {
        n = readSync(fd, chunk, 0, chunk.length, null);
      } catch {
        break;
      }
      if (n <= 0) break;
      chunks.push(Buffer.from(chunk.subarray(0, n)));
      total += n;
      const data = Buffer.concat(chunks);
      let newlines = 0;
      for (let i = 0; i < data.length; i++) {
        if (data[i] === 0x0a) newlines++;
      }
      if (newlines >= maxLines) break;
    }
    const data = Buffer.concat(chunks);
    const parsed: unknown[] = [];
    let start = 0;
    for (let i = 0; i < data.length && parsed.length < maxLines; i++) {
      if (data[i] !== 0x0a) continue;
      const end = i > start && data[i - 1] === 0x0d ? i - 1 : i;
      const line = data.subarray(start, end).toString("utf8").trim();
      start = i + 1;
      if (!line) continue;
      try {
        parsed.push(JSON.parse(line));
      } catch {
        // Skip unparseable header lines.
      }
    }
    if (parsed.length < maxLines && start < data.length) {
      const trailing = data.subarray(start).toString("utf8").trim();
      if (trailing) {
        try {
          parsed.push(JSON.parse(trailing));
        } catch {
          // Ignore an incomplete trailing line.
        }
      }
    }
    return parsed;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
      }
    }
  }
}

export function valueToText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function clipChars(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 1) return trimmed.slice(0, Math.max(0, maxChars));
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

export function normalizeTimestamp(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isNaN(ms) ? trimmed : new Date(ms).toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  return null;
}

const FILE_ARG_KEYS = [
  "Path",
  "TargetFile",
  "TargetDirectory",
  "ScriptPath",
  "Cwd",
  "path",
  "file_path",
  "filePath",
  "file",
  "target_file",
  "targetFile",
  "source",
  "destination",
];

export function extractFilesFromArgs(args: unknown, out: string[]): void {
  let obj: unknown = args;
  if (typeof args === "string") {
    try {
      obj = JSON.parse(args);
    } catch {
      return;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
  const record = obj as Record<string, unknown>;
  for (const key of FILE_ARG_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim() && value.length < 300) {
      out.push(value.trim());
    }
  }
  const paths = record.paths;
  if (Array.isArray(paths)) {
    for (const item of paths) {
      if (typeof item === "string" && item.trim() && item.length < 300) {
        out.push(item.trim());
      }
    }
  }
}

export function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values.filter((value) => value.length > 0)));
}
