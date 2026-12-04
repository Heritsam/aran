import { hasOwn } from "./guards.js";
import { stripBom } from "./text.js";

export function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

export function serializeCsvRows(
  rows: Readonly<Record<string, string>>,
  orderedIds?: readonly string[],
): string {
  const keys = orderedIds ?? Object.keys(rows);
  const lines = ["ID,Value"];
  for (const key of keys) {
    const value = rows[key] ?? "";
    lines.push(`${escapeCsvCell(key)},${escapeCsvCell(value)}`);
  }
  return `${lines.join("\n")}\n`;
}

export function parseCsvRows(text: string): Record<string, string> {
  const normalized = stripBom(text);
  const records: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      if (cell.length !== 0) {
        throw new Error("Unexpected quote inside unquoted CSV field");
      }
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && normalized[i + 1] === "\n") {
        i += 1;
      }
      row.push(cell);
      cell = "";
      records.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }

  if (inQuotes) {
    throw new Error("Unterminated quoted CSV field");
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    records.push(row);
  }

  const header = records[0];
  if (!header || header.length !== 2 || header[0] !== "ID" || header[1] !== "Value") {
    throw new Error("Expected CSV columns ID,Value");
  }

  const result: Record<string, string> = {};
  for (let idx = 1; idx < records.length; idx += 1) {
    const record = records[idx];
    if (!record || record.length !== 2) {
      throw new Error(`Invalid CSV row at line ${idx + 1}`);
    }
    const id = record[0];
    const value = record[1];
    if (id === undefined || value === undefined || hasOwn(result, id)) {
      throw new Error(`Invalid or duplicate CSV row ID at line ${idx + 1}`);
    }
    result[id] = value;
  }
  return result;
}
