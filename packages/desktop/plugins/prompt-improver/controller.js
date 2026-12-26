// Runs the improver's dialog: opens it over the composer's text, carries out what `machine.step` asks for, and puts the
// text the user takes back into the composer.

const analyze = require("./analyze");
const machine = require("./machine");
const dialog = require("./dialog");

const GENERATE = "/api/experimental/generate/text";
const SEARCH_LIMIT = 40;
const COMMAND = /^\s*\/[\w:.-]+(?:\s|$)/;

function create(deps) {
    const { I18n, Composer, Toast, Dialog, Server, Sessions, Models, Workspace, Browser, editors, changed, model } = deps;
    let state = machine.create();

    function dispatch(event) {
        const [next, effects] = machine.step(state, event);
        if (next !== state) {
            state = next;
            changed.Fire();
        }
        for (const effect of effects) {
            task.spawn(effect.type === "search" ? search : rewrite, effect);
        }
    }

    async function search(effect) {
        const found = await Promise.all(
            effect.words.map((word) => Workspace.SearchFilesAsync(word, { limit: SEARCH_LIMIT }).catch(() => []))
        );
        dispatch({ type: "files.found", attempt: effect.attempt, items: analyze.rank(found.flat(), effect.words) });
    }

    async function rewrite(effect) {
        const answer = await Server.RequestAsync(
            "POST",
            GENERATE,
            { prompt: analyze.instructions(effect.text), model: effect.model },
            { timeout: 60 }
        );
        const text = (answer.json?.data?.text ?? "").trim();
        if (!answer.ok || text === "") {
            const message = answer.json?.message || answer.error || I18n.T("ai.empty");
            dispatch({ type: "rewrite.failed", attempt: effect.attempt, message });
            return;
        }
        dispatch({ type: "rewrite.done", attempt: effect.attempt, text, dropped: analyze.dropped(effect.text, text) });
    }

    function openPage() {
        const session = Sessions.Routed();
        const tab = session && Browser.Available() ? Browser.Active(session.id) : null;
        const url = tab ? tab.Url() : "";
        return /^https?:/.test(url) ? url : null;
    }

    // What the dialog shows, worked out from the message, the ticks and the answers.
    function view() {
        const open = state.dialog;
        const files = open.files.tag === "ready" ? open.files.items : [];
        const picked = files.filter((file) => file.on).map((file) => file.path);
        const page = open.page?.on ? open.page.url : null;
        const asked = analyze.questions(open.parsed, picked.length > 0 || page !== null);
        const answers = Object.fromEntries(asked.map((id) => [id, editors[id].Text().trim()]));
        return { open, asked, text: analyze.compose(open.parsed, { answers, files: picked, page }) };
    }

    const models = () =>
        Models.List().map((entry) => ({
            value: `${entry.providerId}/${entry.modelId}`,
            label: entry.providerName ? `${entry.name} · ${entry.providerName}` : entry.name,
        }));

    const env = {
        I18n,
        editors,
        dispatch,
        model,
        models,
        ask() {
            const entry = Models.List().find((item) => `${item.providerId}/${item.modelId}` === model.Get());
            if (entry) {
                dispatch({
                    type: "rewrite.asked",
                    text: view().text,
                    model: { providerID: entry.providerId, id: entry.modelId },
                });
            }
        },
        take(text) {
            const before = state.dialog.parsed.source;
            dispatch({ type: "closed" });
            Dialog.Close();
            Composer.SetText(text);
            Composer.Focus();
            Toast.Show({
                title: I18n.T("done.title"),
                description: I18n.T("done.description"),
                actions: [
                    {
                        label: I18n.T("done.undo"),
                        variant: "secondary",
                        run: () => {
                            // The user may have typed on or sent it since; only the text put here is taken back.
                            if (Composer.Text() === text) {
                                Composer.SetText(before);
                            }
                        },
                    },
                ],
            });
        },
        cancel() {
            dispatch({ type: "closed" });
            Dialog.Close();
        },
    };

    for (const editor of Object.values(editors)) {
        editor.Changed.Connect(() => dispatch({ type: "edited" }));
    }

    return {
        open() {
            const source = Composer.Text();
            if (source.trim() === "") {
                Toast.Info(I18n.T("empty.title"), I18n.T("empty.description"));
                return;
            }
            // A command is read by its first word, which has to stay first.
            if (COMMAND.test(source)) {
                Toast.Info(I18n.T("slash.title"), I18n.T("slash.description"));
                return;
            }
            for (const editor of Object.values(editors)) {
                editor.SetText("");
            }
            dispatch({ type: "opened", parsed: analyze.parse(source), page: openPage() });
            Dialog.Open("improve");
        },
        dismissed: () => dispatch({ type: "closed" }),
        render(host) {
            if (state.dialog.tag === "closed") {
                return null;
            }
            const typed = Object.values(editors).map((editor) => editor.Version());
            const version = [changed.Version(), model.Version(), I18n.Locale().id, Models.List().length, ...typed].join(":");
            return host.Memo("prompt-improver-dialog", version, () => dialog.render(env, view()));
        },
    };
}

module.exports = { create };
