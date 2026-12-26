// The improver's dialog: closed, or open over one message with its file search and its optional rewrite by a model.
// `step` returns the next state and the effects to run. Answers carry the `attempt` they belong to, so one that lands
// after the dialog closed or asked again changes nothing.

const CLOSED = Object.freeze({ tag: "closed" });

function create() {
    return { issued: 0, dialog: CLOSED };
}

function open(state, change) {
    return { ...state, dialog: { ...state.dialog, ...change } };
}

function step(state, event) {
    const dialog = state.dialog;
    if (event.type === "opened") {
        const attempt = state.issued + 1;
        const search = event.parsed.paths.length === 0 && event.parsed.keywords.length > 0;
        return [
            {
                issued: attempt,
                dialog: {
                    tag: "open",
                    attempt,
                    parsed: event.parsed,
                    files: search ? { tag: "searching" } : { tag: "ready", items: [] },
                    page: event.page ? { url: event.page, on: false } : null,
                    rewrite: { tag: "none" },
                },
            },
            search ? [{ type: "search", attempt, words: event.parsed.keywords }] : [],
        ];
    }
    if (dialog.tag === "closed") {
        return [state, []];
    }
    if (event.type === "closed") {
        return [{ ...state, dialog: CLOSED }, []];
    }
    if (event.type === "files.found") {
        if (event.attempt !== dialog.attempt || dialog.files.tag !== "searching") {
            return [state, []];
        }
        return [open(state, { files: { tag: "ready", items: event.items } }), []];
    }
    if (event.type === "rewrite.asked") {
        if (dialog.rewrite.tag === "running") {
            return [state, []];
        }
        const attempt = state.issued + 1;
        return [
            { ...open(state, { rewrite: { tag: "running", attempt } }), issued: attempt },
            [{ type: "rewrite", attempt, text: event.text, model: event.model }],
        ];
    }
    if (event.type === "rewrite.done" || event.type === "rewrite.failed") {
        if (dialog.rewrite.tag !== "running" || dialog.rewrite.attempt !== event.attempt) {
            return [state, []];
        }
        return [
            open(state, {
                rewrite:
                    event.type === "rewrite.done"
                        ? { tag: "ready", text: event.text, dropped: event.dropped }
                        : { tag: "failed", message: event.message },
            }),
            [],
        ];
    }
    // Everything below changes what the message says, so a rewrite of the older text no longer applies.
    if (event.type === "file.toggled" && dialog.files.tag === "ready") {
        const items = dialog.files.items.map((file) => (file.path === event.path ? { ...file, on: !file.on } : file));
        return [open(state, { files: { tag: "ready", items }, rewrite: { tag: "none" } }), []];
    }
    if (event.type === "page.toggled" && dialog.page) {
        return [open(state, { page: { ...dialog.page, on: !dialog.page.on }, rewrite: { tag: "none" } }), []];
    }
    if (event.type === "edited" || event.type === "rewrite.discarded") {
        return dialog.rewrite.tag === "none" ? [state, []] : [open(state, { rewrite: { tag: "none" } }), []];
    }
    return [state, []];
}

module.exports = { create, step };
