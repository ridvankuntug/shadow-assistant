type Source = {
  /** The caller's `typescript` module. */
  ts: unknown;
  /** URL of the file that exports `type`. */
  file: URL;
  /** Name of the exported union. */
  type: string;
};

export type ExampleFrames = Record<string, { type: string }>;

/** See contract.mjs. `typeErrors`: compiler message per example name; `missing`: parts of the type no example shows. */
export function checkExamples(
  options: Source & { examples: ExampleFrames },
): { typeErrors: Record<string, string>; missing: string[] };

/** The values of an exported union of string constants. */
export function unionValues(options: Source): string[];
