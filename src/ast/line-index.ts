/**
 * Maps UTF-16 code unit offsets (as emitted by oxc-parser) to 1-based line/column
 * positions. Columns are counted in UTF-16 code units to match editor and JS string
 * indices.
 */
export class LineIndex {
  private readonly source: string;
  private readonly lineStarts: number[];

  constructor(source: string) {
    this.source = source;
    const starts: number[] = [0];
    for (let i = 0; i < source.length; i++) {
      if (source.charCodeAt(i) === 10) starts.push(i + 1);
    }
    this.lineStarts = starts;
  }

  /** 1-based line number containing the given UTF-16 offset. */
  lineOf(offset: number): number {
    const clamped = this.clamp(offset);
    let low = 0;
    let high = this.lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if ((this.lineStarts[mid] as number) <= clamped) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  }

  /** 1-based column (UTF-16 code units) of the given offset within its line. */
  columnOf(offset: number): number {
    const clamped = this.clamp(offset);
    const line = this.lineOf(clamped);
    const lineStart = this.lineStarts[line - 1] as number;
    return clamped - lineStart + 1;
  }

  positionOf(offset: number): { line: number; column: number } {
    return { line: this.lineOf(offset), column: this.columnOf(offset) };
  }

  /** Source text of a 1-based line, without its trailing newline characters. */
  lineText(line: number): string {
    const start = this.lineStarts[line - 1];
    if (start === undefined) return "";
    const next = this.lineStarts[line] ?? this.source.length;
    let end = next;
    while (
      end > start &&
      (this.source.charCodeAt(end - 1) === 10 || this.source.charCodeAt(end - 1) === 13)
    ) {
      end--;
    }
    return this.source.slice(start, end);
  }

  private clamp(offset: number): number {
    if (!Number.isFinite(offset)) return 0;
    return Math.max(0, Math.min(offset, this.source.length));
  }
}
