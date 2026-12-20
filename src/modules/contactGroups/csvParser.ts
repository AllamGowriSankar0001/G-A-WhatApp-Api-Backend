export type ParsedCsvContact = {
  phone: string;
  name: string | null;
  variables: Record<string, string>;
};

export type CsvParseResult = {
  valid: ParsedCsvContact[];
  invalidRows: Array<{ row: number; value: string; reason: string }>;
  headers: string[];
};

function parseRows(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (char === '"') {
      if (quoted && input[index + 1] === '"') {
        field += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (char === ',' && !quoted) {
      row.push(field.trim());
      field = '';
    } else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && input[index + 1] === '\n') index += 1;
      row.push(field.trim());
      field = '';
      if (row.some((value) => value !== '')) rows.push(row);
      row = [];
    } else {
      field += char;
    }
  }
  row.push(field.trim());
  if (row.some((value) => value !== '')) rows.push(row);
  return rows;
}

export function parseContactCsv(buffer: Buffer): CsvParseResult {
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const rows = parseRows(text);
  if (rows.length === 0) return { valid: [], invalidRows: [{ row: 1, value: '', reason: 'CSV is empty' }], headers: [] };

  const headers = rows[0].map((header) => header.trim());
  const phoneIndex = headers.findIndex((header) => ['phone', 'phone_number', 'phone number', 'mobile', 'telephone'].includes(header.toLowerCase()));
  if (phoneIndex < 0) {
    return { valid: [], invalidRows: [{ row: 1, value: '', reason: 'Required phone column is missing' }], headers };
  }

  const nameIndex = headers.findIndex((header) => ['name', 'full_name', 'full name', 'customer_name'].includes(header.toLowerCase()));
  const valid: ParsedCsvContact[] = [];
  const invalidRows: Array<{ row: number; value: string; reason: string }> = [];
  const seen = new Set<string>();

  for (let rowIndex = 1; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    const rawPhone = row[phoneIndex]?.trim() ?? '';
    const digits = rawPhone.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) {
      invalidRows.push({ row: rowIndex + 1, value: rawPhone, reason: 'Phone number must contain 10 to 15 digits' });
      continue;
    }
    if (seen.has(digits)) {
      invalidRows.push({ row: rowIndex + 1, value: rawPhone, reason: 'Duplicate phone number in CSV' });
      continue;
    }
    seen.add(digits);

    const variables: Record<string, string> = {};
    headers.forEach((header, index) => {
      if (index === phoneIndex || index === nameIndex) return;
      const key = header.trim();
      if (key) variables[key] = row[index]?.trim() ?? '';
    });

    valid.push({
      phone: digits,
      name: nameIndex >= 0 ? row[nameIndex]?.trim() || null : null,
      variables,
    });
  }

  return { valid, invalidRows, headers };
}
