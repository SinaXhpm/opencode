// Reads a rough message with plain rules and lays it out again. The user's words are only moved, never changed or
// dropped: a small model tried in this place turned requests into their opposite.

const FENCE = /```[\s\S]*?```/g;
const PATH = /(?:[A-Za-z]:[\\/])?(?:[\w.@-]+[\\/])+[\w.@-]+|\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|css|scss|html|json|md|mdx|py|rs|go|java|kt|swift|php|rb|cs|cpp|c|h|sql|sh|ps1|ya?ml|toml|vue|svelte)\b/g;
const URL = /https?:\/\/[^\s)>"']+/g;
const NEGATIVE = "(?:do not|don'?t|never|without|only|must not|mustn'?t|avoid|keep)";
const LIMIT = new RegExp(`^(?:(?:and|but|please|pls)\\s+)*${NEGATIVE}\\b`, "i");
// Where a limit starts inside a sentence. "only", "without" and the rest stay put unless "and" or "but" comes first:
// in "csv only for admin" a cut would settle which word "only" belongs to.
const BEFORE_LIMIT = new RegExp(`\\s*,?\\s+((?:and|but)\\s+${NEGATIVE}\\s|(?:do not|don'?t|must not|mustn'?t)\\s)`, "gi");
const ERROR_LINE = /^\s*at\s+\S+.*[:(]\d+|\b\w*(?:Error|Exception)\b\s*:|^\s*(?:error|fatal|panic)\b[^a-z]*[:[]/i;
const ERROR_WORD = /\b(?:errors?|exception|crash(?:es|ed|ing)?|fail(?:s|ed|ing|ure)?)\b/i;
const PROBLEM = /\b(?:broken?|bugs?|errors?|exception|crash\w*|fail\w*|slow|wrong|stuck|missing|outside|overlap\w*|overflow\w*|freez\w*|(?:not|n'?t|dont|doesnt|isnt|cant) (?:work|show|load|open|save|update|respond)\w*)\b/i;
const EXPECTED = /\b(?:should|expected|supposed to|so that)\b/i;
const VAGUE = /\b(?:better|nicer|faster|slow|improve|optimi[sz]e|cleaner|modern|prettier)\b/i;
const QUESTION = /^(?:why|how|what|which|where|when|who|is|are|does|do|can|could|would|should)\b/i;
const ACTION = /\b(?:fix|add|make|change|remove|delete|create|build|update|move|rename|replace|implement|write|refactor|improve|optimi[sz]e|convert|install|upgrade)\b/i;
const LIST_ITEM = /^\s*(?:[-*]|\d+[.)])\s+/;
const PLACE = /\b[\w-]+ (?:page|screen|dialog|modal|form|menu|tab|panel|component|table|endpoint|route)\b|\b(?:header|footer|sidebar|navbar|homepage|dashboard)\b/i;
const TEST_FILE = /(?:^|[\\/._-])(?:tests?|specs?|stor(?:y|ies))(?:[\\/._-]|$)/i;
const COMMON = new Set(
    ("about after again also because been before being best better button change check code could create does doing done dont each " +
        "error errors every exactly faster feature file files find first from have help here image improve into issue just know like " +
        "look make many more most move much need nice only open other page please problem project remove screen should show " +
        "slow some something still take takes text than that them then there these they thing this those touch update user users using very want what " +
        "when where which while will with without work working would write wrong your broken fail fails failed build phone crash crashes crashed include includes inside outside downgrade " +
        "anything everything existing explain keep mode nicer nothing once saves twice works")
        .split(" ")
);
const SKIPPED = /(?:^|[\\/])(?:node_modules|dist|build|target|out|coverage|vendor|\.git|\.next|locales?)[\\/]|\.(?:lock|map|min\.js|snap|png|jpe?g|svg|ico|gif|webp|woff2?)$/i;

const MAX_QUESTIONS = 3;
const MAX_FILES = 6;

function matches(text, pattern) {
    return [...new Set(text.match(pattern) || [])];
}

function clauses(line) {
    return line
        .replace(LIST_ITEM, "")
        .replace(/(\w\w[.!?;])\s+/g, "$1\n")
        .replace(BEFORE_LIMIT, "\n$1")
        .split("\n")
        .map((part) => part.trim().replace(/[.;,]+$/, ""))
        .filter((part) => part !== "");
}

function kindOf(clause) {
    if (LIMIT.test(clause)) {
        return "limit";
    }
    if (EXPECTED.test(clause) && !QUESTION.test(clause)) {
        return "expected";
    }
    if (PROBLEM.test(clause)) {
        return "problem";
    }
    return "task";
}

// The words worth a file search: long enough, and not the ones every request has.
function keywords(text) {
    const words = text.replace(URL, " ").toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) || [];
    return [...new Set(words)].filter((word) => !COMMON.has(word) && !ACTION.test(word)).slice(0, 4);
}

function parse(source) {
    const blocks = source.match(FENCE) || [];
    const lines = source.replace(FENCE, "\n").split("\n").filter((line) => line.trim() !== "");
    const errors = lines.filter((line) => ERROR_LINE.test(line));
    const prose = lines.filter((line) => !ERROR_LINE.test(line));
    const found = prose.flatMap((line) => clauses(line)).map((text) => ({ kind: kindOf(text), text }));
    // Limits and wishes with nothing they belong to are the request itself: "do not change anything, just explain it".
    const parts = found.some((part) => part.kind === "task" || part.kind === "problem")
        ? found
        : found.map((part) => ({ kind: "task", text: part.text }));
    const words = prose.join("\n");
    const asks = parts.length > 0 && QUESTION.test(parts[0].text) && !ACTION.test(words);
    const list = prose.filter((line) => LIST_ITEM.test(line)).length;
    return {
        source,
        blocks,
        errors,
        parts,
        paths: matches(source.replace(URL, " "), PATH),
        urls: matches(words, URL),
        keywords: keywords(words),
        question: asks,
        tasks: Math.max(list, parts.filter((part) => part.kind !== "limit" && ACTION.test(part.text)).length),
    };
}

// What to ask for, the most useful first. `placed` says the place is known another way, such as a ticked file.
function questions(parsed, placed) {
    const text = parsed.parts.map((part) => part.text).join("\n");
    const has = (kind) => parsed.parts.some((part) => part.kind === kind);
    const out = [];
    if (ERROR_WORD.test(text) && parsed.errors.length === 0 && parsed.blocks.length === 0) {
        out.push("error");
    }
    if (parsed.question) {
        return out;
    }
    if (!placed && parsed.paths.length === 0 && parsed.urls.length === 0 && !PLACE.test(text)) {
        out.push("where");
    }
    // What should happen instead of an error is that there is none.
    if (has("problem") && !has("expected") && !ERROR_WORD.test(text)) {
        out.push("expected");
    }
    if (VAGUE.test(text) && !/\d/.test(text)) {
        out.push("measure");
    }
    return out.slice(0, MAX_QUESTIONS);
}

// Files whose name has one of the words, the closest first. One is ticked for the user only when it is the single
// file named exactly so.
function rank(paths, words) {
    const seen = new Set();
    const files = paths.flatMap((path) => {
        if (seen.has(path) || SKIPPED.test(path) || /[\\/]$/.test(path)) {
            return [];
        }
        seen.add(path);
        const stem = path.split(/[\\/]/).pop().split(".")[0].toLowerCase();
        const test = TEST_FILE.test(path);
        const exact = words.includes(stem) && !test;
        const score = exact ? 3 : words.some((word) => stem.includes(word)) ? 2 : 0;
        return score === 0 ? [] : [{ path, exact, score: test ? 1 : score }];
    });
    const only = files.filter((file) => file.exact).length === 1;
    return files
        .sort((a, b) => b.score - a.score || a.path.length - b.path.length)
        .slice(0, MAX_FILES)
        .map((file) => ({ path: file.path, on: only && file.exact }));
}

function section(label, items) {
    if (items.length === 0) {
        return [];
    }
    return items.length === 1 ? [`${label}: ${items[0]}`] : [`${label}:\n${items.map((item) => `- ${item}`).join("\n")}`];
}

// The message laid out again. `answers` holds what the user typed under each question.
function compose(parsed, facts) {
    const answer = (id) => (facts.answers[id] ? [facts.answers[id]] : []);
    const where = [...answer("where"), ...facts.files, ...(facts.page ? [facts.page] : [])];
    const error = answer("error").map((text) => (text.includes("\n") ? `\n\`\`\`\n${text}\n\`\`\`` : text));
    if (parsed.question) {
        return [parsed.source.trim(), ...section("Where", where), ...section("Error", error)].join("\n");
    }
    const of = (kind) => parsed.parts.filter((part) => part.kind === kind).map((part) => part.text);
    const labels = { task: "Task", problem: "Problem" };
    const main = [...new Set(parsed.parts.map((part) => part.kind))].filter((kind) => labels[kind]);
    const extra = [
        ...section("Where", where),
        ...section("Expected", [...of("expected"), ...answer("expected")]),
        ...section("Done when", answer("measure")),
        ...section("Limits", of("limit").map((text) => text.replace(/^(?:and|but)\s+/i, ""))),
        ...section("Error", error),
    ];
    // One plain request with nothing to add reads best as it was written.
    if (main.length < 2 && extra.length === 0) {
        return parsed.source.trim();
    }
    return [
        ...main.flatMap((kind) => section(labels[kind], of(kind))),
        ...extra,
        ...(parsed.errors.length > 0 ? [`Error:\n\`\`\`\n${parsed.errors.join("\n")}\n\`\`\``] : []),
        ...parsed.blocks,
    ].join("\n");
}

// Facts of `source` a model's rewrite no longer has: paths, addresses, numbers, quoted text and limits.
function dropped(source, result) {
    const facts = [
        ...matches(source.replace(URL, " "), PATH),
        ...matches(source, URL),
        ...matches(source.replace(URL, " ").replace(PATH, " "), /\b\d+(?:[.,]\d+)*\b/g),
        ...matches(source, /`[^`\n]+`|"[^"\n]+"/g).map((text) => text.slice(1, -1)),
    ];
    const low = result.toLowerCase();
    const lost = [...new Set(facts)].filter((fact) => !low.includes(fact.toLowerCase()));
    const limits = parse(source).parts.filter((part) => part.kind === "limit");
    if (limits.length > 0 && !/\b(?:not|never|without|only|avoid|keep|no)\b|n't\b/i.test(result)) {
        lost.push(...limits.map((part) => part.text));
    }
    return lost;
}

function instructions(text) {
    return [
        "Rewrite the request below so that a coding assistant understands it at once. Reply with the rewritten request only.",
        "- Write clear, short English. Translate it if it is in another language.",
        "- Keep every fact, file path, address, number, name, quoted text and limit exactly as given.",
        "- Do not add requirements, features, causes or guesses the user did not write, and do not answer the request.",
        "- Keep the labels that are there, such as Task, Where and Limits. Leave out empty ones.",
        "",
        "<request>",
        text,
        "</request>",
    ].join("\n");
}

module.exports = { parse, questions, rank, compose, dropped, instructions };
