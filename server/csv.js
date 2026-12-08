import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const EMAIL_IN_TEXT_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

export function parseCsvBuffer(buffer) {
  const text = decodeBuffer(buffer);
  if (!text.trim()) {
    throw new Error('The uploaded file is empty.');
  }
  let records;
  try {
    records = parse(text, {
      columns: false,
      skip_empty_lines: true,
      relax_column_count: true,
      relax_quotes: true,
      bom: true,
      trim: true,
      record_delimiter: ['\r\n', '\n', '\r'],
    });
  } catch (err) {
    throw new Error(`Could not parse CSV: ${err.message}`);
  }
  if (!records.length) throw new Error('No rows found in the CSV file.');
  if (records.length < 1) throw new Error('CSV has no header row.');

  const width = records.reduce((max, row) => Math.max(max, row.length), 0);
  if (width === 0) throw new Error('CSV has no columns.');

  const headerRow = records[0];
  const columns = [];
  for (let i = 0; i < width; i += 1) {
    const raw = (headerRow[i] ?? '').toString().trim();
    let name = raw || `Column ${i + 1}`;
    // guarantee unique headers
    let suffix = 2;
    const base = name;
    while (columns.includes(name)) {
      name = `${base} (${suffix})`;
      suffix += 1;
    }
    columns.push(name);
  }

  const rows = records.slice(1).map((row) => {
    const obj = {};
    columns.forEach((col, i) => {
      obj[col] = row[i] === undefined ? '' : String(row[i]);
    });
    return obj;
  });

  const emailCounts = columns.map((col) => {
    let count = 0;
    for (const row of rows) {
      if (isEmailLike(row[col])) count += 1;
    }
    return { column: col, count };
  });

  const detectedEmailColumn = detectEmailColumn(columns, emailCounts, rows);

  return {
    columns,
    rows,
    emailCounts,
    detectedEmailColumn,
    totalRows: rows.length,
  };
}

function decodeBuffer(buffer) {
  // Handle UTF-8 with/without BOM and UTF-16 LE/BE.
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.slice(2).toString('utf16le');
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.from(buffer.slice(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  return buffer.toString('utf8');
}

export function isEmailLike(value) {
  if (value === null || value === undefined) return false;
  return EMAIL_RE.test(String(value).trim());
}

export function extractEmail(value) {
  if (value === null || value === undefined) return '';
  const raw = String(value).trim();
  if (!raw) return '';
  if (EMAIL_RE.test(raw)) return raw.toLowerCase();
  const match = raw.match(EMAIL_IN_TEXT_RE);
  return match ? match[0].toLowerCase() : '';
}

function detectEmailColumn(columns, emailCounts, rows) {
  const byName = columns.find((c) => /^(e-?mail|email.?address|work.?email|business.?email|contact.?email|email1)$/i.test(c.trim()));
  const sampleSize = Math.max(1, Math.min(rows.length, 200));
  const scored = emailCounts
    .map((entry) => {
      let sampleHits = 0;
      for (let i = 0; i < sampleSize; i += 1) {
        if (isEmailLike(rows[i]?.[entry.column])) sampleHits += 1;
      }
      return { ...entry, sampleRatio: sampleHits / sampleSize };
    })
    .sort((a, b) => b.sampleRatio - a.sampleRatio || b.count - a.count);

  const best = scored[0];
  if (!best || best.count === 0) {
    // fall back to a name-based guess even if empty
    if (byName) return { column: byName, confidence: 'low', reason: 'Matched by column name only' };
    return { column: null, confidence: 'none', reason: 'No email-like values found' };
  }

  if (byName && byName === best.column) {
    return { column: best.column, confidence: 'high', reason: 'Column name and values both look like emails' };
  }
  if (best.sampleRatio >= 0.5) {
    return {
      column: best.column,
      confidence: best.sampleRatio >= 0.9 ? 'high' : 'medium',
      reason: `${best.count} of ${rows.length} rows contain a valid email in "${best.column}"`,
    };
  }
  if (byName) return { column: byName, confidence: 'low', reason: 'Matched by column name only' };
  return {
    column: best.column,
    confidence: 'low',
    reason: `Only ${best.count} rows look like emails in "${best.column}"`,
  };
}

function sanitizeCell(value) {
  if (value === null || value === undefined) return '';
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  // Protect against CSV formula injection in spreadsheet apps.
  if (/^[=+\-@\t\r]/.test(s)) return `'${s}`;
  return s;
}

export function rowsToCsv(columns, rows) {
  const safeRows = rows.map((row) => columns.map((col) => sanitizeCell(row[col])));
  return stringify([columns, ...safeRows], { header: false });
}

export function sendCsv(res, filename, columns, rows) {
  const csv = rowsToCsv(columns, rows);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(`\uFEFF${csv}`);
}
