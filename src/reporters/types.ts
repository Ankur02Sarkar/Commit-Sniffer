export interface ReportOptions {
  /** Emit ANSI color codes (pretty format only). */
  color: boolean;
  /** Hide warnings from the printed findings while keeping full counts. */
  quiet: boolean;
  /** Emit single-line JSON (used by --agent). */
  compactJson?: boolean;
}
