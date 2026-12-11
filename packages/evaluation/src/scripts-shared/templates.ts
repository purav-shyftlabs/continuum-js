// Question templates and section-label parsing of generate_eval_dataset.py.
import { pyRegExp, pyStrip } from "@shyftlabs/continuum-core";
import { choice, mulberry32 } from "./random.js";

/** Seed of every seeded selection in the dataset scripts. */
export const RANDOM_SEED = 42;

/** Question templates for IRC sections. */
export const _IRC_TEMPLATES: readonly string[] = [
  "What does {title} cover under US federal tax law?",
  "Explain the rules and requirements of {title} under the IRC.",
  "How does {title} apply to US taxpayers?",
  "What are the key provisions of {title}?",
  "Under IRC §{section}, what is the tax treatment for {topic}?",
  "What are the eligibility requirements for {title}?",
  "How is {topic} defined or calculated under IRC §{section}?",
  "What limitations or thresholds apply under {title}?",
];

/** Question templates for Treasury Regulations. */
export const _TREASURY_REG_TEMPLATES: readonly string[] = [
  "What does {title} require under the Treasury Regulations?",
  "Explain the rules set out in {title}.",
  "How does {title} apply to taxpayers?",
  "What are the key provisions of {title}?",
  "What compliance obligations does {title} impose?",
];

/** Question templates for case law (tax_court, appellate, scotus, fed_claims). */
export const _CASE_TEMPLATES: readonly string[] = [
  "What was the court's holding in {title}?",
  "What tax issue was decided in {title}?",
  "What did the court rule regarding the tax dispute in {title}?",
  "What are the key facts and outcome of {title}?",
  "How did the court analyze the tax law question in {title}?",
];

/** Question templates for tax treaties. */
export const _TREATY_TEMPLATES: readonly string[] = [
  "What are the key provisions of the {title}?",
  "How does the {title} affect withholding taxes on dividends and interest?",
  "What residency and permanent establishment rules apply under the {title}?",
  "How does the {title} prevent double taxation for US taxpayers?",
  "What income types are covered or exempt under the {title}?",
];

/** A dataset item: `source_type` and `title`, plus `section_num`/`topic` for IRC sections. */
export type DatasetItem = Record<string, string>;

/** `str.format(**vars)` for `{name}` placeholders. */
export const fmt = (template: string, vars: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? "");

/** A template picked by a RNG seeded with RANDOM_SEED + seedOffset. */
export function _pickTemplate(templates: readonly string[], seedOffset: number): string {
  return choice(mulberry32(RANDOM_SEED + seedOffset), templates);
}

// Python `\w` is Unicode-aware; `.` stops only at \n.
const SECTION_RE = pyRegExp(String.raw`§\s*([\p{L}\p{N}_\-]+)\s*[-–]\s*([^\n]+)`);

/** `[sectionNum, topic, title]` from a Cornell section label; empty strings when unusable. */
export function _cleanSectionLabel(label: string): [string, string, string] {
  if (["Repealed", "Renumbered", "[Reserved]"].some((kw) => label.includes(kw)))
    return ["", "", ""];
  const m = SECTION_RE.exec(label);
  if (!m) return ["", "", ""];
  const sectionNum = pyStrip(m[1] as string);
  const topic = pyStrip(pyStrip(m[2] as string).replace(/\]+$/, ""));
  return [sectionNum, topic, `IRC §${sectionNum} – ${topic}`];
}

/** The question for an item: a seeded template for its source type, filled in. */
export function makeQuestion(item: DatasetItem, seedOffset: number): string {
  const st = item.source_type;
  const title = item.title ?? "";
  if (st === "irc") {
    return fmt(_pickTemplate(_IRC_TEMPLATES, seedOffset), {
      section: item.section_num ?? "",
      topic: (item.topic ?? "").toLowerCase(),
      title,
    });
  }
  if (st === "treasury_reg")
    return fmt(_pickTemplate(_TREASURY_REG_TEMPLATES, seedOffset), { title });
  if (st === "treaty") return fmt(_pickTemplate(_TREATY_TEMPLATES, seedOffset), { title });
  // tax_court, appellate, scotus, fed_claims
  return fmt(_pickTemplate(_CASE_TEMPLATES, seedOffset), { title });
}

const COURT_LABEL: Record<string, string> = {
  tax_court: "US Tax Court",
  appellate: "US Court of Appeals",
  scotus: "US Supreme Court",
  fed_claims: "US Court of Federal Claims",
};

/** The rubric-style expected output for an item. */
export function makeExpectedOutput(item: DatasetItem): string {
  const st = item.source_type ?? "";
  const title = item.title;
  if (st === "irc") {
    return `This question concerns ${title}. A correct answer should accurately describe the tax rules, requirements, or provisions under this IRC section.`;
  }
  if (st === "treasury_reg") {
    return `This question concerns ${title}. A correct answer should accurately describe the Treasury Regulation requirements and how they apply to taxpayers.`;
  }
  if (st === "treaty") {
    return `This question concerns the ${title}. A correct answer should describe the treaty's key provisions including withholding rates, residency rules, and double taxation relief.`;
  }
  const courtLabel = Object.hasOwn(COURT_LABEL, st) ? COURT_LABEL[st] : "court";
  return `This question concerns the ${courtLabel} case ${title}. A correct answer should describe the tax issue decided, the court's holding, and the legal reasoning applied.`;
}
