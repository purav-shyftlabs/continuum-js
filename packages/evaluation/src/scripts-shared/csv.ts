// `csv.DictReader` over a whole string: a minimal RFC 4180 parser (quoted fields with commas,
// doubled quotes and line breaks; \r\n, \n or \r row ends). Blank rows are skipped as in Python.

/** Parse CSV text into rows of fields. */
export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const endRow = (): void => {
    row.push(field);
    // A blank line is one empty unquoted field; DictReader skips it.
    if (row.length > 1 || row[0] !== "" || quoted) rows.push(row);
    row = [];
    field = "";
    quoted = false;
  };
  while (i < text.length) {
    const c = text[i] as string;
    if (c === '"' && field === "" && !quoted) {
      quoted = true;
      // Read the quoted section up to its closing quote; "" is an escaped quote.
      i++;
      while (i < text.length) {
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        field += text[i];
        i++;
      }
      continue;
    }
    if (c === ",") {
      row.push(field);
      field = "";
      quoted = false;
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endRow();
    } else {
      field += c;
    }
    i++;
  }
  if (field !== "" || row.length > 0 || quoted) endRow();
  return rows;
}

/**
 * `list(csv.DictReader(io.StringIO(text)))`: the first row names the fields. A short row maps the
 * missing fields to null (Python's None); extra fields are dropped.
 */
export function parseCsv(text: string): Record<string, string | null>[] {
  const [header, ...rows] = parseCsvRows(text);
  if (!header) return [];
  return rows.map((r) => Object.fromEntries(header.map((name, j) => [name, r[j] ?? null])));
}
