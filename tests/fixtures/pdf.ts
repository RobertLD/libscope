/** Hand-built PDFs for parser tests: text placed at coordinates, ruled lines and an outline. */

export interface PdfOutlineItem {
  title: string;
  /** 0-based index of the page the bookmark points at. */
  page?: number;
  /** Name of a destination in the catalog's /Dests dictionary (see `namedDests`). */
  namedDest?: string;
  children?: PdfOutlineItem[];
}

export interface PdfOptions {
  outline?: PdfOutlineItem[];
  /** Destination name -> 0-based page index. */
  namedDests?: Record<string, number>;
}

/** Content-stream operators that draw `text` with its baseline starting at (x, y). */
export function pdfText(x: number, y: number, text: string): string {
  return `BT /F1 10 Tf ${x} ${y} Td (${text}) Tj ET`;
}

/** Content-stream operators that draw one text line per entry, top to bottom. */
export function pdfLines(lines: string[], top = 380): string {
  return lines.map((line, i) => pdfText(20, top - i * 15, line)).join("\n");
}

/** Content-stream operators that stroke a grid with the given column and row edges. */
export function pdfGrid(xs: number[], ys: number[]): string {
  const [left, right] = [Math.min(...xs), Math.max(...xs)];
  const [bottom, top] = [Math.min(...ys), Math.max(...ys)];
  return [
    ...ys.map((y) => `${left} ${y} m ${right} ${y} l S`),
    ...xs.map((x) => `${x} ${bottom} m ${x} ${top} l S`),
  ].join(" ");
}

/**
 * Content-stream operators for a ruled table whose first row has its baseline at `top`.
 * Rows are 15 units high and columns 100 units wide, starting at x = 10.
 */
export function pdfTable(rows: string[][], top: number): string {
  const columns = rows[0]?.length ?? 0;
  const cells = rows.flatMap((row, r) =>
    row.map((cell, c) => pdfText(20 + c * 100, top - r * 15, cell)),
  );
  const xs = Array.from({ length: columns + 1 }, (_, c) => 10 + c * 100);
  const ys = Array.from({ length: rows.length + 1 }, (_, r) => top + 10 - r * 15);
  return [...cells, pdfGrid(xs, ys)].join("\n");
}

/** Builds a PDF with one page per content stream. */
export function buildPdf(pageStreams: string[], options: PdfOptions = {}): Buffer {
  const pageCount = pageStreams.length;
  const pageIds = pageStreams.map((_, i) => 3 + i * 2);
  const fontId = 3 + pageCount * 2;
  const outline = options.outline ?? [];
  const outlineRootId = fontId + 1;
  const pageRef = (page: number): string => `${pageIds[page] ?? 0} 0 R`;

  const outlineObjects = new Map<number, string>();
  let nextId = outlineRootId + 1;
  const addItems = (items: PdfOutlineItem[], parentId: number): number[] => {
    const ids = items.map(() => nextId++);
    for (const [i, item] of items.entries()) {
      const parts = [`/Title (${item.title})`, `/Parent ${parentId} 0 R`];
      if (i > 0) parts.push(`/Prev ${ids[i - 1]} 0 R`);
      if (i < items.length - 1) parts.push(`/Next ${ids[i + 1]} 0 R`);
      if (item.namedDest !== undefined) parts.push(`/Dest (${item.namedDest})`);
      if (item.page !== undefined) parts.push(`/Dest [${pageRef(item.page)} /Fit]`);
      const children = item.children ?? [];
      if (children.length > 0) {
        const childIds = addItems(children, ids[i]!);
        parts.push(
          `/First ${childIds[0]} 0 R`,
          `/Last ${childIds.at(-1)} 0 R`,
          `/Count ${children.length}`,
        );
      }
      outlineObjects.set(ids[i]!, `<< ${parts.join(" ")} >>`);
    }
    return ids;
  };
  const topIds = addItems(outline, outlineRootId);

  const catalog = ["/Type /Catalog", "/Pages 2 0 R"];
  if (outline.length > 0) catalog.push(`/Outlines ${outlineRootId} 0 R`);
  const dests = Object.entries(options.namedDests ?? {});
  if (dests.length > 0) {
    const entries = dests.map(([name, page]) => `/${name} [${pageRef(page)} /Fit]`);
    catalog.push(`/Dests << ${entries.join(" ")} >>`);
  }

  const kids = pageIds.map((id) => `${id} 0 R`);
  const objects = [
    `<< ${catalog.join(" ")} >>`,
    `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pageCount} >>`,
  ];
  for (const [i, stream] of pageStreams.entries()) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Contents ${pageIds[i]! + 1} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  if (outline.length > 0) {
    objects.push(
      `<< /Type /Outlines /First ${topIds[0]} 0 R /Last ${topIds.at(-1)} 0 R /Count ${outline.length} >>`,
    );
    for (let id = outlineRootId + 1; id < nextId; id++) objects.push(outlineObjects.get(id) ?? "");
  }

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [i, body] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  }
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}
