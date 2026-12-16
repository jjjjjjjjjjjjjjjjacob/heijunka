// Deterministic ASD-STE100 lint for agent-to-agent prose. It runs on `send` and on memory
// writes. It never rewrites text: the sender owns its words, and an LLM rewrite would add
// latency. In `warn` mode the findings go back to the sender; in `block` mode the send fails.
//
// Exempt: fenced code, inline code, quoted lines, URLs, paths and ids.

export type SteFinding = {
  rule: "sentence-length" | "instruction-length" | "passive-voice" | "perfect-tense" | "stacked-hedges" | "synonym-rotation";
  message: string;
  excerpt: string;
};

const MAX_DESCRIPTION_WORDS = 25;
const MAX_INSTRUCTION_WORDS = 20;

// Imperatives that open an instruction sentence.
const IMPERATIVES = new Set([
  "add", "apply", "ask", "build", "change", "check", "close", "copy", "create", "delete", "do", "find", "fix",
  "give", "install", "keep", "let", "make", "merge", "move", "open", "push", "put", "read", "remove", "rename",
  "reply", "report", "run", "send", "set", "show", "start", "stop", "tell", "test", "update", "use", "verify",
  "wait", "write",
]);

const BE = "(?:is|are|was|were|be|been|being)";
const IRREGULAR_PARTICIPLES =
  "built|chosen|done|drawn|driven|found|given|held|kept|known|left|lost|made|put|read|run|seen|sent|set|shown|taken|thrown|told|written|broken|hidden";
// "is used", "was not found", "are being written". "is required" stays flagged: STE prefers
// "X requires Y".
const PASSIVE_RE = new RegExp(`\\b${BE}\\s+(?:not\\s+|also\\s+|now\\s+|then\\s+)?(?:\\w+ly\\s+)?(\\w+ed|${IRREGULAR_PARTICIPLES})\\b`, "i");
// Words ending in -ed that are adjectives in practice.
const PASSIVE_ALLOW = new Set(["based", "red", "interested", "tired", "bored", "closed"]);

const PERFECT_RE = new RegExp(`\\b(?:has|have|had)\\s+(?:not\\s+)?(?:been|(\\w+ed)|${IRREGULAR_PARTICIPLES})\\b`, "i");

const HEDGES = [
  "may", "might", "could", "possibly", "perhaps", "probably", "likely", "seems", "seem", "appears", "appear",
  "somewhat", "arguably", "potentially", "presumably", "maybe",
];
const HEDGE_RE = new RegExp(`\\b(${HEDGES.join("|")})\\b`, "gi");

// One verb per action. Two members of one group in one message is a rotation.
const SYNONYM_GROUPS: string[][] = [
  ["check", "verify", "confirm", "validate"],
  ["delete", "remove", "erase"],
  ["start", "begin", "launch"],
  ["fix", "repair", "resolve"],
  ["show", "display"],
  ["get", "fetch", "retrieve", "obtain"],
];

/** Remove the parts of a text that the rules do not apply to. */
export function proseOnly(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, "\n")
    .replace(/~~~[\s\S]*?(~~~|$)/g, "\n")
    .split("\n")
    .filter((line) => !/^\s*>/.test(line))
    .join("\n")
    .replace(/`[^`\n]*`/g, "CODE")
    .replace(/https?:\/\/\S+/g, "URL")
    .replace(/(?:~|\.{1,2})?\/[\w.@#/-]+/g, "PATH")
    .replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, "ID");
}

/** Sentences: split at terminal punctuation and at line breaks (list items, headings). */
export function sentences(prose: string): string[] {
  const out: string[] = [];
  for (const line of prose.split(/\n+/)) {
    const cleaned = line.replace(/^\s*(?:[-*+]|\d+[.)]|#+)\s+/, "").trim();
    if (!cleaned) continue;
    for (const part of cleaned.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/)) {
      const s = part.trim();
      if (s) out.push(s);
    }
  }
  return out;
}

function words(sentence: string): string[] {
  return sentence.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w));
}

function excerpt(sentence: string): string {
  return sentence.length > 90 ? `${sentence.slice(0, 87)}...` : sentence;
}

function stem(word: string): string {
  return word.toLowerCase().replace(/(ing|ed|es|s)$/, "");
}

export function lintSte(text: string): SteFinding[] {
  const findings: SteFinding[] = [];
  const prose = proseOnly(text);
  for (const sentence of sentences(prose)) {
    const ws = words(sentence);
    const first = ws[0]?.toLowerCase().replace(/[^a-z]/g, "") ?? "";
    const isInstruction = IMPERATIVES.has(first);
    if (isInstruction && ws.length > MAX_INSTRUCTION_WORDS) {
      findings.push({
        rule: "instruction-length",
        message: `Instruction has ${ws.length} words. Use ${MAX_INSTRUCTION_WORDS} or fewer.`,
        excerpt: excerpt(sentence),
      });
    } else if (ws.length > MAX_DESCRIPTION_WORDS) {
      findings.push({
        rule: "sentence-length",
        message: `Sentence has ${ws.length} words. Use ${MAX_DESCRIPTION_WORDS} or fewer.`,
        excerpt: excerpt(sentence),
      });
    }
    const passive = PASSIVE_RE.exec(sentence);
    if (passive && !PASSIVE_ALLOW.has(passive[1]!.toLowerCase())) {
      findings.push({
        rule: "passive-voice",
        message: `Passive voice ("${passive[0]}"). Name the actor and use active voice.`,
        excerpt: excerpt(sentence),
      });
    }
    const perfect = PERFECT_RE.exec(sentence);
    if (perfect) {
      findings.push({
        rule: "perfect-tense",
        message: `Perfect tense ("${perfect[0]}"). Use the simple past or present.`,
        excerpt: excerpt(sentence),
      });
    }
    const hedges = sentence.match(HEDGE_RE) ?? [];
    if (hedges.length >= 2) {
      findings.push({
        rule: "stacked-hedges",
        message: `${hedges.length} hedges (${hedges.join(", ")}). Use one hedge at most.`,
        excerpt: excerpt(sentence),
      });
    }
  }
  const allWords = new Set(words(prose.replace(/[^A-Za-z\s]/g, " ")).map(stem));
  for (const group of SYNONYM_GROUPS) {
    const used = group.filter((w) => allWords.has(stem(w)));
    if (used.length >= 2) {
      findings.push({
        rule: "synonym-rotation",
        message: `Synonyms for one action: ${used.join(", ")}. Pick one verb and reuse it.`,
        excerpt: used.join(" / "),
      });
    }
  }
  return findings;
}

export function formatFindings(findings: SteFinding[]): string {
  return findings.map((f) => `- [${f.rule}] ${f.message} -> "${f.excerpt}"`).join("\n");
}
