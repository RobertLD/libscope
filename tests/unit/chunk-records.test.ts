import { describe, it, expect } from "vitest";
import {
  chunkContent,
  chunkContentDetailed,
  chunkContentStreaming,
  chunkContentStreamingDetailed,
  pageOfLine,
  splitIntoChunkInputs,
  type ChunkRecord,
} from "../../src/core/indexing.js";
import { ValidationError } from "../../src/errors.js";

const NO_OVERLAP = { maxChunkSize: 300, overlapFraction: 0 };

function ranges(records: ChunkRecord[]): Array<[number, number]> {
  return records.map((r) => [r.startLine, r.endLine]);
}

/** Words that are unique in a document, so that a piece of text identifies its source line. */
function words(tag: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `${tag}w${i}`).join(" ");
}

function bodyLines(record: ChunkRecord): string[] {
  const lines = record.content.split("\n");
  return lines[0]?.startsWith("Context: ") ? lines.slice(1) : lines;
}

/** Checks that a record's range names the source lines its first and last text came from. */
function expectRangeMatchesText(record: ChunkRecord, source: string[]): void {
  const body = bodyLines(record);
  expect(record.startLine).toBeLessThanOrEqual(record.endLine);
  expect(source[record.startLine]).toContain(body[0]);
  expect(source[record.endLine]).toContain(body.at(-1));
}

function expectEveryLineCovered(records: ChunkRecord[], source: string[]): void {
  const uncovered = source.flatMap((line, i) =>
    line.trim().length > 0 && !records.some((r) => r.startLine <= i && i <= r.endLine) ? [i] : [],
  );
  expect(uncovered).toEqual([]);
}

/** The range invariant of the non-streaming chunker (see chunkContentDetailed). */
function expectRangeInvariant(records: ChunkRecord[], source: string[]): void {
  for (const record of records) expectRangeMatchesText(record, source);
  for (let i = 1; i < records.length; i++) {
    const prev = records[i - 1]!;
    const next = records[i]!;
    expect(next.startLine).toBeGreaterThanOrEqual(prev.endLine);
    expect(next.endLine).toBeGreaterThanOrEqual(prev.endLine);
    if (next.startLine === prev.endLine) {
      const shared = source[next.startLine]!.trim();
      expect(prev.content.endsWith(shared) || next.content.startsWith(shared)).toBe(false);
    }
  }
  expectEveryLineCovered(records, source);
}

/** Deterministic pseudo-random numbers (mulberry32). */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateDocument(seed: number, lineCount: number): string[] {
  const next = random(seed);
  return Array.from({ length: lineCount }, (_, i) => {
    const kind = next();
    const tag = `s${seed}l${i}`;
    if (kind < 0.2) return "";
    if (kind < 0.3) return `${"#".repeat(1 + Math.floor(next() * 4))} Heading ${tag}`;
    if (kind < 0.45) return `| ${tag}a | ${tag}b | ${tag}c |`;
    if (kind < 0.55) return words(tag, 60 + Math.floor(next() * 80));
    if (kind < 0.6) return `${tag}${"x".repeat(250 + Math.floor(next() * 500))}`;
    if (kind < 0.65) return `  ${words(tag, 3)}  `;
    return words(tag, 1 + Math.floor(next() * 25));
  });
}

describe("chunkContentDetailed line ranges", () => {
  it("returns no records for empty or blank content", () => {
    expect(chunkContentDetailed("")).toEqual([]);
    expect(chunkContentDetailed("  \n\n\t\n")).toEqual([]);
  });

  it("gives a single chunk the first and last non-blank line", () => {
    expect(chunkContentDetailed("\n\nIntro\n\nBody text\n\n\n")).toEqual([
      { content: "Intro\n\nBody text", headingPath: [], startLine: 2, endLine: 4 },
    ]);
  });

  it("starts a range at each heading and leaves the Context line out of it", () => {
    const content = "# A\na text\n\n## B\nb text\n# C\nc text";
    const records = chunkContentDetailed(content, NO_OVERLAP);

    expect(records.map((r) => r.content)).toEqual([
      "# A\na text",
      "Context: A\n## B\nb text",
      "# C\nc text",
    ]);
    expect(ranges(records)).toEqual([
      [0, 1],
      [3, 4],
      [5, 6],
    ]);
  });

  it("maps paragraphs separated by several blank lines to their own lines", () => {
    const paragraphs = ["pa", "pb", "pc", "pd"].map((tag) => words(tag, 20));
    const content = paragraphs.join("\n\n\n\n");
    const records = chunkContentDetailed(content, NO_OVERLAP);

    expect(records.map((r) => r.content)).toEqual([
      `${paragraphs[0]}\n\n${paragraphs[1]}`,
      paragraphs[2],
      paragraphs[3],
    ]);
    expect(ranges(records)).toEqual([
      [0, 4],
      [8, 8],
      [12, 12],
    ]);
  });

  it("gives every piece of a word-split line that line, shared by consecutive chunks", () => {
    const source = ["before", words("long", 120), "after"];
    const records = chunkContentDetailed(source.join("\n"), NO_OVERLAP);

    expect(records.length).toBeGreaterThan(3);
    expect(ranges(records)).toEqual([
      [0, 1],
      ...records.slice(2).map((): [number, number] => [1, 1]),
      [2, 2],
    ]);
    expectRangeInvariant(records, source);
  });

  it("gives every piece of a hard-split line with no whitespace that line", () => {
    const records = chunkContentDetailed(`intro\n\n${"A".repeat(700)}`, NO_OVERLAP);

    expect(records.map((r) => r.content.length)).toEqual([5, 300, 300, 100]);
    expect(ranges(records)).toEqual([
      [0, 0],
      [2, 2],
      [2, 2],
      [2, 2],
    ]);
  });

  it("accounts for whitespace trimmed around a split", () => {
    const source = [`   ${words("lead", 70)}   `, "", `  ${words("tail", 5)}`];
    const records = chunkContentDetailed(source.join("\n"), NO_OVERLAP);

    expect(ranges(records).at(-1)).toEqual([2, 2]);
    expectRangeInvariant(records, source);
  });

  it("counts lines the same way for multi-byte text", () => {
    const source = ["# Überblick", "日本語のテキスト 🚀", "", "## Détails", "ça marche"];
    const records = chunkContentDetailed(source.join("\n"), NO_OVERLAP);

    expect(ranges(records)).toEqual([
      [0, 1],
      [3, 4],
    ]);
    expect(records[1]?.headingPath).toEqual(["Überblick", "Détails"]);
  });

  it("reports the same ranges and heading paths with and without overlap", () => {
    const content = ["# A", words("a", 80), "## B", words("b", 80), "# C", words("c", 20)].join(
      "\n",
    );
    const plain = chunkContentDetailed(content, { maxChunkSize: 300, overlapFraction: 0 });
    const overlapped = chunkContentDetailed(content, { maxChunkSize: 300, overlapFraction: 0.2 });

    expect(overlapped.map((r) => r.content)).not.toEqual(plain.map((r) => r.content));
    expect(overlapped.map(({ content: _content, ...rest }) => rest)).toEqual(
      plain.map(({ content: _content, ...rest }) => rest),
    );
    expect(overlapped.map((r) => r.content)).toEqual(
      chunkContent(content, { maxChunkSize: 300, overlapFraction: 0.2 }),
    );
  });

  it.each([200, 300, 1500])(
    "keeps the range invariant on generated documents (maxChunkSize %i)",
    (maxChunkSize) => {
      for (let seed = 1; seed <= 40; seed++) {
        const source = generateDocument(seed, 80);
        const records = chunkContentDetailed(source.join("\n"), {
          maxChunkSize,
          overlapFraction: 0,
        });
        expect(records.every((r) => r.content.length <= maxChunkSize)).toBe(true);
        expectRangeInvariant(records, source);
      }
    },
  );
});

describe("chunkContentDetailed heading paths", () => {
  it("tracks nested, sibling and level-jump headings", () => {
    const content = [
      "preamble",
      "# A",
      "## B",
      "b text",
      "## C",
      "### D",
      "d text",
      "# E",
      "### F",
      "f text",
      "#### not a heading level",
    ].join("\n");

    expect(chunkContentDetailed(content).map((r) => r.headingPath)).toEqual([
      [],
      ["A"],
      ["A", "B"],
      ["A", "C"],
      ["A", "C", "D"],
      ["E"],
      ["E", "F"],
    ]);
  });

  it("replaces a sibling heading that starts a chunk after a size flush", () => {
    const content = ["# A", "## B", words("b", 80), "## C", "c text", "### D", "d text"].join("\n");
    const records = chunkContentDetailed(content, NO_OVERLAP);
    const chunkC = records.find((r) => r.content.startsWith("## C"));
    const chunkD = records.find((r) => r.content.includes("### D"));

    expect(chunkC?.headingPath).toEqual(["A", "C"]);
    expect(chunkD?.headingPath).toEqual(["A", "C", "D"]);
    expect(chunkD?.content).toBe("Context: A > C\n### D\nd text");
  });

  it("gives every piece of an oversized section the section's path", () => {
    const content = ["# A", "## B", words("b", 200)].join("\n");
    const records = chunkContentDetailed(content, NO_OVERLAP);

    expect(records.length).toBeGreaterThan(3);
    expect(records.slice(1).every((r) => r.headingPath.join("/") === "A/B")).toBe(true);
  });
});

describe("chunkContentDetailed tables and line-preferred splits", () => {
  const row = (tag: string): string => `| ${tag} one | ${tag} two | ${tag} three |`;

  it("moves a table that straddles the size limit whole into the next chunk", () => {
    const table = Array.from({ length: 5 }, (_, i) => row(`r${i}`));
    const source = [words("p", 50), "", ...table, "", "after"];
    const records = chunkContentDetailed(source.join("\n"), NO_OVERLAP);

    expect(records.map((r) => r.content)).toEqual([source[0], `${table.join("\n")}\n\nafter`]);
    expect(ranges(records)).toEqual([
      [0, 0],
      [2, 8],
    ]);
  });

  it("keeps the Context line and heading with the text before a carried table", () => {
    const table = Array.from({ length: 5 }, (_, i) => row(`r${i}`));
    const source = ["# A", "## B", words("p", 45), ...table];
    const records = chunkContentDetailed(source.join("\n"), NO_OVERLAP);

    expect(records.map((r) => r.content)).toEqual([
      "# A",
      `Context: A\n## B\n${source[2]}`,
      table.join("\n"),
    ]);
    expect(ranges(records)).toEqual([
      [0, 0],
      [1, 2],
      [3, 7],
    ]);
    expect(records[2]?.headingPath).toEqual(["A", "B"]);
  });

  it("keeps a heading with the first rows of the table directly below it", () => {
    const table = Array.from({ length: 9 }, (_, i) => row(`r${i}`));
    expect(table.join("\n").length).toBeLessThanOrEqual(NO_OVERLAP.maxChunkSize);
    const source = ["# Guide", "", "Intro.", "", "## Error codes", ...table];
    const records = chunkContentDetailed(source.join("\n"), NO_OVERLAP);

    expect(records[0]?.content).toBe("# Guide\n\nIntro.");
    expect(records[1]?.content.startsWith("Context: Guide\n## Error codes\n")).toBe(true);
    expect(bodyLines(records[1]!).filter((l) => l.startsWith("|")).length).toBeGreaterThan(1);
    const rows = records.flatMap((r) => r.content.split("\n")).filter((l) => l.startsWith("|"));
    expect(rows).toEqual(table);
    expect(records.slice(1).every((r) => r.headingPath.join("/") === "Guide/Error codes")).toBe(
      true,
    );
    expectRangeInvariant(records, source);
  });

  it("splits a table larger than a chunk only between rows", () => {
    const table = Array.from({ length: 30 }, (_, i) => row(`r${i}`));
    const source = ["intro", "", ...table];
    const records = chunkContentDetailed(source.join("\n"), NO_OVERLAP);

    expect(records.length).toBeGreaterThan(3);
    const rows = records.flatMap((r) => r.content.split("\n")).filter((l) => l.startsWith("|"));
    expect(rows).toEqual(table);
    expectRangeInvariant(records, source);
  });

  it("splits an oversized paragraph at a line end in its second half", () => {
    const lines = [words("a", 40), words("b", 40)];
    expect(lines[0]!.length).toBeGreaterThan(150);
    expect(chunkContent(lines.join("\n"), NO_OVERLAP)).toEqual(lines);
  });

  it("splits at whitespace when the only line end is in the first half", () => {
    const source = ["short line", words("c", 90)];
    const records = chunkContentDetailed(source.join("\n"), NO_OVERLAP);

    expect(records[0]?.content.startsWith("short line\nc")).toBe(true);
    expect(records[0]?.content.length).toBeGreaterThan(250);
    expect(ranges(records).slice(0, 2)).toEqual([
      [0, 1],
      [1, 1],
    ]);
  });
});

describe("chunkContentStreamingDetailed", () => {
  it("returns the chunks of chunkContentStreaming", () => {
    const content = generateDocument(7, 400).join("\n");
    const options = { windowSize: 2048, maxChunkSize: 300 };

    expect(chunkContentStreamingDetailed(content, options).map((r) => r.content)).toEqual(
      chunkContentStreaming(content, options),
    );
  });

  it("numbers lines from the start of the document and covers every non-blank line", () => {
    const source = Array.from({ length: 600 }, (_, i) =>
      i % 7 === 3 ? "" : words(`n${i}`, 3 + (i % 9)),
    );
    const records = chunkContentStreamingDetailed(source.join("\n"), {
      windowSize: 2048,
      maxChunkSize: 300,
    });

    expect(records.at(-1)?.endLine).toBe(599);
    for (const record of records) expectRangeMatchesText(record, source);
    expectEveryLineCovered(records, source);
  });

  it("rejects a stream", () => {
    expect(() => chunkContentStreamingDetailed({} as never)).toThrow(ValidationError);
  });
});

describe("pageOfLine", () => {
  it("returns the last page that starts at or before the line", () => {
    const starts = [0, 3, 5];
    expect([0, 1, 2, 3, 4, 5, 6, 99].map((line) => pageOfLine(starts, line))).toEqual([
      1, 1, 1, 2, 2, 3, 3, 3,
    ]);
    expect(pageOfLine([0], 12)).toBe(1);
  });

  it("throws when no page starts at or before the line", () => {
    expect(() => pageOfLine([], 0)).toThrow(ValidationError);
    expect(() => pageOfLine([2, 4], 1)).toThrow("No page starts at or before line 1");
  });
});

describe("splitIntoChunkInputs", () => {
  const content = "# A\na text\n\n# B\nb text\nmore b";

  it("returns heading paths and no pages without page starts", () => {
    expect(splitIntoChunkInputs(content)).toEqual([
      { content: "# A\na text", headingPath: ["A"] },
      { content: "# B\nb text\nmore b", headingPath: ["B"] },
    ]);
  });

  it("adds the pages of each chunk's first and last line", () => {
    const chunks = splitIntoChunkInputs(content, [0, 2, 5]);
    expect(chunks.map((c) => [c.pageStart, c.pageEnd])).toEqual([
      [1, 1],
      [2, 3],
    ]);
  });
});
