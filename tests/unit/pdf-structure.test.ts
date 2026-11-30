import { describe, it, expect, afterEach, vi } from "vitest";
import { PDFParse } from "pdf-parse";
import {
  PdfParser,
  PDF_TABLE_BATCH_PAGES,
  PDF_TABLE_BUDGET_MS,
  PDF_TABLE_MAX_PAGES,
} from "../../src/core/parsers/pdf.js";
import { ValidationError } from "../../src/errors.js";
import { buildPdf, pdfLines, pdfTable, type PdfOutlineItem } from "../fixtures/pdf.js";

const parser = new PdfParser();

type TableResult = Awaited<ReturnType<PDFParse["getTable"]>>;
type TableParams = Parameters<PDFParse["getTable"]>[0];

async function rawText(pdf: Buffer): Promise<string> {
  const raw = new PDFParse({ data: new Uint8Array(pdf) });
  try {
    return (await raw.getText({ pageJoiner: "" })).text;
  } finally {
    await raw.destroy();
  }
}

function pages(...pageLines: string[][]): string[] {
  return pageLines.map((lines) => pdfLines(lines));
}

async function parseText(pageLines: string[][], outline: PdfOutlineItem[]): Promise<string> {
  return (await parser.parseWithPages(buildPdf(pages(...pageLines), { outline }))).text;
}

/** Makes the pdf.js document unable to resolve outline destinations. */
function hideDestinationResolver(): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const getInfo = PDFParse.prototype.getInfo;
  vi.spyOn(PDFParse.prototype, "getInfo").mockImplementation(async function (
    this: PDFParse,
    ...args
  ) {
    const info = await getInfo.apply(this, args);
    const doc = (this as unknown as { doc: Record<string, unknown> }).doc;
    doc["getDestination"] = undefined;
    return info;
  });
}

const TABLE_ROWS = [
  ["Code", "Name", "Meaning"],
  ["E01", "Timeout", "No answer"],
  ["E02", "Refused", "Rejected"],
];
const TABLE_MARKDOWN = [
  "| Code | Name | Meaning |",
  "| --- | --- | --- |",
  "| E01 | Timeout | No answer |",
  "| E02 | Refused | Rejected |",
].join("\n");

function tablePage(label: string): string {
  return [pdfLines([label], 380), pdfTable(TABLE_ROWS, 330), pdfLines(["After"], 250)].join("\n");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PdfParser.parseWithPages: plain text", () => {
  it("returns the getText text and one page start for a single page", async () => {
    const pdf = buildPdf(pages(["Alpha", "Beta"]));
    const parsed = await parser.parseWithPages(pdf);

    expect(parsed.text).toBe("Alpha\nBeta\n\n");
    expect(parsed.text).toBe(await rawText(pdf));
    expect(parsed.pageStartLines).toEqual([0]);
    expect(await parser.parse(pdf)).toBe(parsed.text);
  });

  it("reports the first line of each of two pages", async () => {
    const pdf = buildPdf(pages(["One a", "One b"], ["Two"]));
    const parsed = await parser.parseWithPages(pdf);

    expect(parsed.text).toBe(await rawText(pdf));
    expect(parsed.pageStartLines).toEqual([0, 3]);
    expect(parsed.text.split("\n")[3]).toBe("Two");
  });

  it("gives an empty middle page its own strictly increasing start", async () => {
    const pdf = buildPdf(pages(["One a", "One b"], [], ["Three"]));
    const parsed = await parser.parseWithPages(pdf);

    expect(parsed.text).toBe("One a\nOne b\n\n\n\nThree\n\n");
    expect(parsed.text).toBe(await rawText(pdf));
    expect(parsed.pageStartLines).toEqual([0, 3, 5]);
  });

  it("throws ValidationError for content that is not a PDF", async () => {
    await expect(parser.parseWithPages(Buffer.from("not a pdf"))).rejects.toThrow(ValidationError);
  });

  it("destroys the pdf-parse instance on success and on failure", async () => {
    const destroy = vi.spyOn(PDFParse.prototype, "destroy");
    await parser.parseWithPages(buildPdf(pages(["Alpha"])));
    expect(destroy).toHaveBeenCalledTimes(1);

    vi.spyOn(PDFParse.prototype, "getText").mockRejectedValue(new Error("boom"));
    await expect(parser.parseWithPages(buildPdf(pages(["Alpha"])))).rejects.toThrow(
      "Failed to parse PDF: boom",
    );
    expect(destroy).toHaveBeenCalledTimes(2);
  });
});

describe("PdfParser.parseWithPages: outline headings", () => {
  it("turns lines named by explicit destinations into headings", async () => {
    const text = await parseText(
      [
        ["Intro", "First body"],
        ["Setup", "Second body"],
      ],
      [
        { title: "Intro", page: 0 },
        { title: "Setup", page: 1 },
      ],
    );
    expect(text).toBe("# Intro\nFirst body\n\n# Setup\nSecond body\n\n");
  });

  it("resolves named destinations", async () => {
    const pdf = buildPdf(pages(["Intro", "Body"], ["Setup", "More"]), {
      outline: [{ title: "Setup", namedDest: "setup" }],
      namedDests: { setup: 1 },
    });
    const parsed = await parser.parseWithPages(pdf);

    expect(parsed.text).toBe("Intro\nBody\n\n# Setup\nMore\n\n");
    expect(parsed.pageStartLines).toEqual([0, 3]);
  });

  it("uses outline depth 1 to 3 as the heading level and ignores depth 4", async () => {
    const text = await parseText(
      [["Part", "Chapter", "Section", "Detail", "Body"]],
      [
        {
          title: "Part",
          page: 0,
          children: [
            {
              title: "Chapter",
              page: 0,
              children: [{ title: "Section", page: 0, children: [{ title: "Detail", page: 0 }] }],
            },
          ],
        },
      ],
    );
    expect(text).toBe("# Part\n## Chapter\n### Section\nDetail\nBody\n\n");
  });

  it("converts only the destination page's line when the title repeats on every page", async () => {
    const text = await parseText(
      [
        ["Guide", "One"],
        ["Guide", "Two"],
        ["Guide", "Three"],
      ],
      [{ title: "Guide", page: 1 }],
    );
    expect(text).toBe("Guide\nOne\n\n# Guide\nTwo\n\nGuide\nThree\n\n");
  });

  it("leaves a contents page that lists the titles as text", async () => {
    const text = await parseText(
      [
        ["Contents", "Intro", "Setup"],
        ["Intro", "Body"],
        ["Setup", "More"],
      ],
      [
        { title: "Intro", page: 1 },
        { title: "Setup", page: 2 },
      ],
    );
    expect(text).toBe("Contents\nIntro\nSetup\n\n# Intro\nBody\n\n# Setup\nMore\n\n");
  });

  it("matches in order when one page has the same title twice", async () => {
    const text = await parseText(
      [["Notes", "First", "Notes", "Second"]],
      [
        { title: "Notes", page: 0 },
        { title: "Notes", page: 0 },
        { title: "Notes", page: 0 },
      ],
    );
    expect(text).toBe("# Notes\nFirst\n# Notes\nSecond\n\n");
  });

  it("matches a numbered line to an unnumbered outline title and the reverse", async () => {
    const text = await parseText(
      [["2.1 Setup", "Body", "Usage  Notes", "More"]],
      [
        { title: "setup", page: 0 },
        { title: "3.2 Usage Notes", page: 0 },
      ],
    );
    expect(text).toBe("# 2.1 Setup\nBody\n# Usage Notes\nMore\n\n");
  });

  it("drops an outline entry whose title is not in the text or is blank", async () => {
    const pdf = buildPdf(pages(["Intro", "Body"]), {
      outline: [
        { title: "Missing", page: 0 },
        { title: " ", page: 0 },
      ],
    });
    expect((await parser.parseWithPages(pdf)).text).toBe(await rawText(pdf));
  });

  it("does not convert a line longer than 200 characters", async () => {
    const long = "word ".repeat(45).trim();
    const short = "word ".repeat(40).trim();
    vi.spyOn(PDFParse.prototype, "getText").mockResolvedValue({
      pages: [{ num: 1, text: `${long}\n${short}` }],
    } as Awaited<ReturnType<PDFParse["getText"]>>);
    const pdf = buildPdf(pages(["Placeholder"]), {
      outline: [
        { title: long, page: 0 },
        { title: short, page: 0 },
      ],
    });
    expect((await parser.parseWithPages(pdf)).text).toBe(`${long}\n# ${short}\n\n`);
  });

  it("without page resolution converts a title only when one line has it", async () => {
    hideDestinationResolver();
    const text = await parseText(
      [
        ["Guide", "Intro", "One"],
        ["Guide", "Setup", "Two"],
      ],
      [
        { title: "Guide", page: 1 },
        { title: "Setup", page: 1 },
        { title: "Setup", page: 1 },
      ],
    );
    expect(text).toBe("Guide\nIntro\nOne\n\nGuide\n# Setup\nTwo\n\n");
  });

  it("treats a destination that does not resolve as an unknown page", async () => {
    const pdf = buildPdf(pages(["Intro", "Body"], ["Intro", "Setup"]), {
      outline: [
        { title: "Intro", namedDest: "absent" },
        { title: "Setup", namedDest: "absent" },
      ],
    });
    expect((await parser.parseWithPages(pdf)).text).toBe("Intro\nBody\n\nIntro\n# Setup\n\n");
  });

  it("returns the plain text when the outline cannot be read", async () => {
    vi.spyOn(PDFParse.prototype, "getInfo").mockRejectedValue(new Error("no info"));
    const pdf = buildPdf(pages(["Intro", "Body"]), { outline: [{ title: "Intro", page: 0 }] });
    const parsed = await parser.parseWithPages(pdf);

    expect(parsed.text).toBe("Intro\nBody\n\n");
    expect(parsed.pageStartLines).toEqual([0]);
  });
});

describe("PdfParser.parseWithPages: ruled tables", () => {
  it("renders a ruled table as a markdown table and keeps the page starts right", async () => {
    const pdf = buildPdf([tablePage("Before"), pdfLines(["Next page"])]);
    const parsed = await parser.parseWithPages(pdf);

    expect(parsed.text).toBe(`Before\n\n${TABLE_MARKDOWN}\n\nAfter\n\nNext page\n\n`);
    const lines = parsed.text.split("\n");
    expect(parsed.pageStartLines).toEqual([0, lines.indexOf("Next page")]);
  });

  it("does not use a table row as an outline heading target after it is a heading", async () => {
    const pdf = buildPdf([tablePage("Before")], { outline: [{ title: "Before", page: 0 }] });
    expect((await parser.parseWithPages(pdf)).text).toBe(
      `# Before\n\n${TABLE_MARKDOWN}\n\nAfter\n\n`,
    );
  });

  it("ignores a box with a single cell", async () => {
    const pdf = buildPdf([[pdfLines(["Before"]), pdfTable([["Boxed"]], 330)].join("\n")]);
    expect((await parser.parseWithPages(pdf)).text).toBe(await rawText(pdf));
  });

  it("escapes a pipe inside a cell", async () => {
    const rows = [
      ["Flag", "Use"],
      ["a|b", "Either"],
    ];
    const pdf = buildPdf([pdfTable(rows, 330)]);
    expect((await parser.parseWithPages(pdf)).text).toBe(
      "\n| Flag | Use |\n| --- | --- |\n| a\\|b | Either |\n\n\n",
    );
  });

  it.each([
    [
      "rows that are not lines of the page",
      [
        ["Code", "Name"],
        ["E09", "Other"],
      ],
    ],
    ["a single row", [["Code", "Name", "Meaning"]]],
    ["a single column", [["Code"], ["E01"]]],
    ["rows of different widths", [["Code", "Name", "Meaning"], ["E01 Timeout No answer"]]],
    [
      "an empty row",
      [
        ["Code", "Name", "Meaning"],
        ["", "", ""],
      ],
    ],
  ])("leaves the text alone for %s", async (_name, table) => {
    const pdf = buildPdf([tablePage("Before")]);
    vi.spyOn(PDFParse.prototype, "getTable").mockResolvedValue({
      pages: [{ num: 1, tables: [table] }],
    } as TableResult);
    expect((await parser.parseWithPages(pdf)).text).toBe(await rawText(pdf));
  });

  it("returns the text when table extraction throws", async () => {
    const pdf = buildPdf([tablePage("Before")]);
    vi.spyOn(PDFParse.prototype, "getTable").mockRejectedValue(new Error("no tables"));
    const parsed = await parser.parseWithPages(pdf);

    expect(parsed.text).toBe(await rawText(pdf));
    expect(parsed.pageStartLines).toEqual([0]);
  });
});

describe("PdfParser.parseWithPages: table bounds", () => {
  it("has the documented bounds", () => {
    expect([PDF_TABLE_MAX_PAGES, PDF_TABLE_BUDGET_MS, PDF_TABLE_BATCH_PAGES]).toEqual([
      200, 5000, 10,
    ]);
  });

  it("asks for tables on the first 200 pages only, 10 pages at a time", async () => {
    const pdf = buildPdf(Array.from({ length: 203 }, (_, i) => pdfLines([`Page ${i + 1}`])));
    const getTable = vi
      .spyOn(PDFParse.prototype, "getTable")
      .mockResolvedValue({ pages: [] } as unknown as TableResult);
    const parsed = await parser.parseWithPages(pdf);

    const requested = getTable.mock.calls.map(([params]) => params?.partial ?? []);
    expect(requested).toHaveLength(20);
    expect(requested.every((batch) => batch.length === 10)).toBe(true);
    expect(requested.flat()).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    expect(parsed.pageStartLines).toHaveLength(203);
  });

  it("requests a short last batch", async () => {
    const pdf = buildPdf(Array.from({ length: 12 }, (_, i) => pdfLines([`Page ${i + 1}`])));
    const getTable = vi
      .spyOn(PDFParse.prototype, "getTable")
      .mockResolvedValue({ pages: [] } as unknown as TableResult);
    await parser.parseWithPages(pdf);

    expect(getTable.mock.calls.map(([params]) => params?.partial)).toEqual([
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      [11, 12],
    ]);
  });

  it("keeps the tables found before the time budget ran out", async () => {
    const pdf = buildPdf(Array.from({ length: 12 }, (_, i) => tablePage(`Page ${i + 1}`)));
    const realNow = performance.now.bind(performance);
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => realNow() + elapsed);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const original = PDFParse.prototype.getTable;
    const getTable = vi.spyOn(PDFParse.prototype, "getTable").mockImplementation(async function (
      this: PDFParse,
      params?: TableParams,
    ) {
      const result = await original.call(this, params);
      elapsed += PDF_TABLE_BUDGET_MS + 1;
      return result;
    });
    const text = (await parser.parseWithPages(pdf)).text;

    expect(getTable).toHaveBeenCalledTimes(1);
    expect(text).toContain(`Page 10\n\n${TABLE_MARKDOWN}\n\nAfter`);
    expect(text).toContain("Page 11\nCode Name Meaning\nE01 Timeout No answer");
    expect(text.split(TABLE_MARKDOWN)).toHaveLength(11);
  });

  it("keeps earlier tables and the text when a later batch throws", async () => {
    const pdf = buildPdf(Array.from({ length: 25 }, (_, i) => tablePage(`Page ${i + 1}`)));
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const original = PDFParse.prototype.getTable;
    const getTable = vi.spyOn(PDFParse.prototype, "getTable").mockImplementation(async function (
      this: PDFParse,
      params?: TableParams,
    ) {
      if (params?.partial?.includes(11)) throw new Error("bad page");
      return original.call(this, params);
    });
    const parsed = await parser.parseWithPages(pdf);

    expect(getTable).toHaveBeenCalledTimes(2);
    expect(parsed.text.split(TABLE_MARKDOWN)).toHaveLength(11);
    expect(parsed.text).toContain("Page 25\nCode Name Meaning");
    expect(parsed.pageStartLines).toHaveLength(25);
  });
});
