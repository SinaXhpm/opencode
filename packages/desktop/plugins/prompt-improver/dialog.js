// The improver's dialog: the questions, the files and page to add, the message before and after, and the actions.

const ui = require("@opencode/ui");

const HEADING = Object.freeze({ size: 13, weight: "medium", lineHeight: 20, color: "text-strong" });
const NOTE = Object.freeze({ size: 12, lineHeight: 16, color: "text-weak", wrap: true });
const BODY = Object.freeze({ size: 13, lineHeight: 20, color: "text-base", wrap: true, selectable: true });

// Rough on purpose: about four characters a token, enough to compare two versions of one message.
function tokens(text) {
    return Math.max(1, Math.round(text.length / 4));
}

function questions(env, asked) {
    if (asked.length === 0) {
        return [];
    }
    return [
        ui.col({ key: "improve-questions", w: "full", gap: 10 }, [
            ui.text(env.I18n.T("questions.title"), HEADING),
            ...asked.map((id) =>
                ui.col({ key: `improve-question-${id}`, w: "full", gap: 4 }, [
                    ui.text(env.I18n.T(`question.${id}`), NOTE),
                    ui.field({
                        key: `improve-answer-${id}`,
                        w: "full",
                        editor: env.editors[id],
                        label: env.I18n.T(`question.${id}`),
                        placeholder: env.I18n.T(`question.${id}.placeholder`),
                        multiline: id === "error",
                    }),
                ])
            ),
        ]),
    ];
}

function facts(env, open) {
    const items = open.files.tag === "ready" ? open.files.items : [];
    const rows = items.map((file) =>
        ui.checkbox({
            key: `improve-file-${file.path}`,
            text: file.path,
            dir: "ltr",
            checked: file.on,
            onChange: () => env.dispatch({ type: "file.toggled", path: file.path }),
        })
    );
    if (open.page) {
        rows.push(
            ui.checkbox({
                key: "improve-page",
                text: env.I18n.T("facts.page", { url: open.page.url }),
                checked: open.page.on,
                onChange: () => env.dispatch({ type: "page.toggled" }),
            })
        );
    }
    if (open.files.tag === "searching") {
        rows.push(ui.text(env.I18n.T("facts.searching"), { ...NOTE, role: "status" }));
    }
    if (rows.length === 0) {
        return [];
    }
    return [
        ui.col({ key: "improve-facts", w: "full", gap: 8 }, [
            ui.text(env.I18n.T("facts.title"), HEADING),
            ui.text(env.I18n.T("facts.description"), NOTE),
            ...rows,
        ]),
    ];
}

function version(env, key, text) {
    return ui.col({ key: `improve-${key}`, w: "full", gap: 6 }, [
        ui.row({ w: "full", justify: "between", align: "center" }, [
            ui.text(env.I18n.T(`version.${key}`), HEADING),
            ui.text(env.I18n.T("version.tokens", { count: tokens(text) }), NOTE),
        ]),
        ui.box({ w: "full", pad: 12, radius: 8, fill: "surface-1", border: "border-weak", borderWidth: 1 }, [
            ui.text(text, BODY),
        ]),
    ]);
}

function notes(env, open) {
    const rewrite = open.rewrite;
    const out = [];
    if (open.parsed.tasks >= 3) {
        out.push(ui.text(env.I18n.T("note.split"), { ...NOTE, key: "improve-split" }));
    }
    if (rewrite.tag === "failed") {
        out.push(
            ui.text(rewrite.message, { ...NOTE, key: "improve-failed", color: "status-danger", role: "alert" })
        );
    }
    if (rewrite.tag === "ready" && rewrite.dropped.length > 0) {
        out.push(
            ui.text(env.I18n.T("ai.dropped", { facts: env.I18n.List(rewrite.dropped) }), {
                ...NOTE,
                key: "improve-dropped",
                color: "status-warning",
                role: "alert",
            })
        );
    }
    return out;
}

function render(env, shown) {
    const open = shown.open;
    const rewrite = open.rewrite;
    const result = rewrite.tag === "ready" ? rewrite.text : shown.text;
    const same = result === open.parsed.source.trim();
    const chosen = env.model.Get();
    const models = env.models();
    const known = models.some((entry) => entry.value === chosen);
    return ui.col({ key: "improve", w: "full", h: "full" }, [
        ui.dialogHeader({ title: env.I18n.T("title"), description: env.I18n.T("description"), wrapTitle: false }),
        ui.col({ key: "improve-body", w: "full", grow: 1, minH: 0, scrollY: true, px: 16, pb: 16, gap: 20 }, [
            ...questions(env, shown.asked),
            ...facts(env, open),
            version(env, "before", open.parsed.source.trim()),
            ...(same ? [ui.text(env.I18n.T("note.same"), { ...NOTE, key: "improve-same" })] : [version(env, "after", result)]),
            ...notes(env, open),
        ]),
        ui.divider(),
        ui.row({ key: "improve-actions", w: "full", px: 16, py: 12, gap: 8, align: "center", shrink: false }, [
            ui.select({
                key: "improve-model",
                w: 220,
                label: env.I18n.T("ai.model"),
                placeholder: env.I18n.T("ai.model"),
                value: known ? chosen : undefined,
                options: models,
                disabled: models.length === 0 || rewrite.tag === "running",
                onChange: (event) => env.model.Set(event.value),
            }),
            rewrite.tag === "ready"
                ? ui.button({
                      key: "improve-ai-discard",
                      text: env.I18n.T("ai.discard"),
                      variant: "ghost",
                      onPress: () => env.dispatch({ type: "rewrite.discarded" }),
                  })
                : ui.button({
                      key: "improve-ai",
                      text: env.I18n.T("ai.ask"),
                      variant: "neutral",
                      disabled: !known,
                      loading: rewrite.tag === "running",
                      help: env.I18n.T("ai.help"),
                      onPress: () => env.ask(),
                  }),
            ui.spacer(),
            ui.button({ key: "improve-cancel", text: env.I18n.T("cancel"), variant: "ghost", onPress: () => env.cancel() }),
            ui.button({
                key: "improve-take",
                text: env.I18n.T("take"),
                variant: "contrast",
                disabled: same || rewrite.tag === "running",
                onPress: () => env.take(result),
            }),
        ]),
    ]);
}

module.exports = { render };
