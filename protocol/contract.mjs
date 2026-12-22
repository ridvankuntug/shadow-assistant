/**
 * Protocol contract check (docs/02 "Protocol examples"), used by the tests of both packages:
 * core/test/protocol-contract.test.ts and ui/src/protocol/contract.test.ts.
 *
 * The frame types exist twice (core/src/protocol.ts, ui/src/protocol/types.ts) and `npm test`
 * strips types without checking them. So this asks the TypeScript compiler itself, at test time,
 * about the real type file and the example frames of examples.json:
 *
 *  - typeErrors: an example the type does not accept (unknown, missing or renamed field, wrong
 *    type, value outside a union), checked as an object literal so extra fields count;
 *  - missing: a part of the type no accepted example shows (message type, field, union value,
 *    optional field present and absent).
 *
 * This folder has no node_modules: the caller passes its own `typescript`.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Opens `import type { <name> } from <file>` with one constant per example. */
function open(ts, fileUrl, typeName, examples) {
  const file = fileURLToPath(fileUrl).replaceAll("\\", "/");
  const probe = join(dirname(file), "__protocol_contract__.ts").replaceAll("\\", "/");
  let source = `import type { ${typeName} } from ${JSON.stringify(file)};\ntype Root = ${typeName};\n`;
  const spans = Object.entries(examples).map(([name, frame], i) => {
    const start = source.length;
    source += `export const e${i}: Root = ${JSON.stringify(frame)};\n`;
    return { name, start, end: source.length };
  });
  const options = {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists } = host;
  host.fileExists = (f) => f === probe || fileExists(f);
  host.getSourceFile = (f, version, ...rest) =>
    f === probe ? ts.createSourceFile(f, source, version, true) : getSourceFile(f, version, ...rest);
  const program = ts.createProgram([probe], options, host);
  const sourceFile = program.getSourceFile(probe);
  const checker = program.getTypeChecker();
  const alias = sourceFile.statements.find((s) => ts.isTypeAliasDeclaration(s));
  const diagnostics = [...program.getSyntacticDiagnostics(sourceFile), ...program.getSemanticDiagnostics(sourceFile)];
  return { checker, root: checker.getTypeFromTypeNode(alias.type), alias, spans, diagnostics };
}

const constituents = (type) => (type.isUnion() ? type.types : [type]);

/** What a type can hold, as facts: `path: string`, `path = "value"`, `path: object`, `path is absent`. */
function typeFacts(ts, checker, node, type, path, out) {
  for (const t of constituents(type)) {
    if (t.flags & ts.TypeFlags.Undefined) continue; // the "absent" fact of an optional field
    if (t.isStringLiteral() || t.isNumberLiteral()) out.add(`${path} = ${JSON.stringify(t.value)}`);
    else if (t.flags & (ts.TypeFlags.BooleanLiteral | ts.TypeFlags.Null)) out.add(`${path} = ${checker.typeToString(t)}`);
    else if (t.flags & ts.TypeFlags.String) out.add(`${path}: string`);
    else if (t.flags & ts.TypeFlags.Number) out.add(`${path}: number`);
    else if (checker.isArrayType(t)) typeFacts(ts, checker, node, checker.getTypeArguments(t)[0], `${path}[]`, out);
    else if (t.flags & ts.TypeFlags.Object) {
      out.add(`${path}: object`);
      const props = checker.getPropertiesOfType(t);
      // Only a fully open object (`Record<string, unknown>`) may have an index signature: its content is not checked.
      if (checker.getIndexInfosOfType(t).some((i) => props.length > 0 || !(i.type.flags & ts.TypeFlags.Unknown))) {
        throw new Error(`protocol/contract.mjs cannot check the index signature of ${checker.typeToString(t)} at ${path}`);
      }
      for (const prop of props) {
        const at = `${path}.${prop.name}`;
        if (prop.flags & ts.SymbolFlags.Optional) out.add(`${at} is absent`);
        typeFacts(ts, checker, node, checker.getTypeOfSymbolAtLocation(prop, node), at, out);
      }
    } else {
      // Never skipped silently: a part that is not understood here would be a part that is not checked.
      throw new Error(`protocol/contract.mjs cannot read the type ${checker.typeToString(t)} at ${path}`);
    }
  }
}

/** The facts one example shows. `objects` collects the keys of every object per path, for the "absent" facts. */
function valueFacts(value, path, facts, objects) {
  if (Array.isArray(value)) {
    for (const v of value) valueFacts(v, `${path}[]`, facts, objects);
  } else if (typeof value === "object" && value !== null) {
    facts.add(`${path}: object`);
    objects.set(path, [...(objects.get(path) ?? []), Object.keys(value)]);
    for (const [k, v] of Object.entries(value)) valueFacts(v, `${path}.${k}`, facts, objects);
  } else {
    facts.add(`${path} = ${JSON.stringify(value)}`);
    facts.add(`${path}: ${typeof value}`);
  }
}

export function checkExamples({ ts, file, type, examples }) {
  const { checker, root, alias, spans, diagnostics } = open(ts, file, type, examples);

  const typeErrors = {};
  for (const d of diagnostics) {
    const text = ts.flattenDiagnosticMessageText(d.messageText, "\n");
    const span = spans.find((s) => d.start >= s.start && d.start < s.end);
    if (!span) throw new Error(`cannot check ${type}: ${text}`);
    typeErrors[span.name] = typeErrors[span.name] ? `${typeErrors[span.name]}\n${text}` : text;
  }

  const shown = new Set();
  const objects = new Map();
  for (const [name, frame] of Object.entries(examples)) {
    if (!(name in typeErrors)) valueFacts(frame, frame.type, shown, objects);
  }
  const isShown = (fact) => {
    const absent = /^(.*)\.([^.]+) is absent$/.exec(fact);
    return absent ? (objects.get(absent[1]) ?? []).some((keys) => !keys.includes(absent[2])) : shown.has(fact);
  };

  const wanted = new Set();
  for (const frame of constituents(root)) {
    const tag = checker.getTypeOfSymbolAtLocation(checker.getPropertyOfType(frame, "type"), alias);
    typeFacts(ts, checker, alias, frame, tag.value, wanted);
  }
  return { typeErrors, missing: [...wanted].filter((fact) => !isShown(fact)) };
}

export function unionValues({ ts, file, type }) {
  return constituents(open(ts, file, type, {}).root).map((t) => t.value);
}
