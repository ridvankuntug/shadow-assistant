/**
 * The learned PC rules (T37, docs/11 "T37 / T17.11"): the second instance of the learned-rule store,
 * `<SHADOW_DATA_DIR>/fast-path/pc-rules.json` with ids `lp-<8 hex>`. Same lifecycle, counters and
 * writes as store.ts; an entry has no `domains` / `keywords`, and its slot is `<hedef>`.
 *
 * The file holds phrasing words only, never the name of an app, a game or a site, nor a row id. A
 * file the Core cannot read is moved aside alone: the Home Assistant rules are in another one.
 */
import { compileLearnedPcTokens, isPcLearnableTool } from "../router-config.js";
import { PC_SERVICE } from "../pc/tool-availability.js";
import { fold } from "../turkish.js";
import { isNegatedWord } from "./negation.js";
import { PC_BINDING, pcSignatureOf } from "./pc-extract.js";
import { validateRule, type LearnedRuleKind } from "./store.js";

export const PC_LEARNED_RULES_FILE = "pc-rules.json";

/** Whether a rule id is a PC rule's (`lp-…`); the store it belongs to. */
export const isPcRuleId = (id: string): boolean => id.startsWith("lp-");

function isPcBinding(v: unknown): boolean {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return o.target === PC_BINDING.target && Object.keys(o).length === 1;
}

export const PC_LEARNED_RULES: LearnedRuleKind = {
  file: PC_LEARNED_RULES_FILE,
  idPrefix: "lp",
  label: "PC ",
  signature: (r) => pcSignatureOf(r.tool),
  allowed(r, config) {
    if (r.service !== PC_SERVICE || !isPcLearnableTool(r.tool) || !config.learning.pcTools.has(r.tool)) return false;
    // Here and not in `validate`: a negated rule must not cost the other rules of the file (quarantine).
    if (r.tokens.some((t) => isNegatedWord(fold(t)))) return false;
    try {
      compileLearnedPcTokens(r.tokens, config.direct.maxNameWords);
      return true;
    } catch {
      return false;
    }
  },
  validate: (v) =>
    validateRule(v, "lp", (o, tokens) => {
      compileLearnedPcTokens(tokens, 8);
      return isPcBinding(o.binding) ? { domains: [], keywords: [], binding: { ...PC_BINDING } } : undefined;
    }),
  toFile: (r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== "domains" && k !== "keywords")),
};
