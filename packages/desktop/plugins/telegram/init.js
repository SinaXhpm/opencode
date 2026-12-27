// Settings > Telegram: the server's Telegram remote control, read and changed through `/api/experimental/telegram`.
// The server runs the bot, so chats stay reachable with no window open. It never sends the token back; the page only
// knows that one is saved.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const machine = require("./machine");

const PATH = "/api/experimental/telegram";
// The width of the app's own text fields in a settings row.
const FIELD = 220;
const NOTE = Object.freeze({ size: 13, weight: "regular", lineHeight: 20, color: "text-muted", role: "status", wrap: true });
const ALERT = Object.freeze({ ...NOTE, color: "status-danger", role: "alert" });

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Dialog = ctx.GetService("Dialog");
    const Server = ctx.GetService("Server");
    const Servers = ctx.GetService("Servers");
    const System = ctx.GetService("System");
    const rev = ctx.CreateSignal();
    const token = ctx.CreateEditor("");
    const group = ctx.CreateEditor("");

    let state = machine.create();
    let server = Servers.Current();
    // The group ID the field was filled with, which tells an edit apart from what the server has.
    let filled = "";

    function dispatch(event) {
        const [next, effects] = machine.step(state, event);
        state = next;
        const info = machine.info(state);
        // A group that became a supergroup has another ID, which the field follows unless it is being edited.
        if (info && group.Text() === filled && filled !== (info.groupID ?? "")) {
            filled = info.groupID ?? "";
            group.SetText(filled);
        }
        for (const effect of effects) {
            run(effect);
        }
        rev.Fire();
    }

    function run(effect) {
        if (effect.type === "saved") {
            if (effect.field === "token") {
                token.SetText("");
            }
            if (effect.field === "group") {
                filled = machine.info(state)?.groupID ?? "";
                group.SetText(filled);
            }
            return;
        }
        const kind = effect.type === "read" ? "read" : "change";
        task.spawn(async () => {
            const answer =
                effect.type === "read"
                    ? await Server.RequestAsync("GET", PATH)
                    : await Server.RequestAsync("PATCH", PATH, effect.patch);
            const info = answer.ok ? answer.json?.data : undefined;
            dispatch(
                info
                    ? { type: `${kind}.done`, attempt: effect.attempt, info }
                    : { type: `${kind}.failed`, attempt: effect.attempt, message: problem(answer) }
            );
        });
    }

    function problem(answer) {
        if (answer.status === 404) {
            return I18n.T("error.unsupported");
        }
        return answer.json?.message || answer.error || I18n.T("common.requestFailed");
    }

    token.Changed.Connect(() => dispatch({ type: "edited", field: "token" }));
    group.Changed.Connect(() => dispatch({ type: "edited", field: "group" }));

    // Runs as the page first shows. Listening sooner would wake the plugin for a page nobody looks at.
    function begin() {
        if (state.server.status !== "unread") {
            return;
        }
        Server.OnEvent("experimental.telegram.").Connect(() => dispatch({ type: "refresh" }));
        Server.Connected.Connect((up) => {
            if (up) {
                dispatch({ type: "refresh" });
            }
        });
        Servers.Changed.Connect(() => {
            if (Servers.Current() === server) {
                return;
            }
            server = Servers.Current();
            token.SetText("");
            group.SetText("");
            filled = "";
            dispatch({ type: "server.switched" });
        });
        dispatch({ type: "shown" });
    }

    function saveToken() {
        const text = token.Text().trim();
        if (!text) {
            return;
        }
        // The first token turns the remote control on: the bot has to run to tell a group's ID.
        const first = !machine.info(state)?.hasToken;
        dispatch({ type: "change", field: "token", patch: first ? { token: text, enabled: true } : { token: text } });
    }

    async function removeToken() {
        const confirmed = await Dialog.ConfirmAsync({
            title: I18n.T("token.remove.title"),
            body: I18n.T("token.remove.body"),
            confirmLabel: I18n.T("remove"),
            destructive: true,
        });
        if (confirmed) {
            dispatch({ type: "change", field: "token", patch: { token: null, enabled: false } });
        }
    }

    function saveGroup() {
        const text = group.Text().trim();
        if (text !== filled) {
            dispatch({ type: "change", field: "group", patch: { groupID: text || null } });
        }
    }

    function control(field, props, button) {
        const failed = state.change.status === "failed" && state.change.field === field ? state.change.message : null;
        const line = ui.row({ gap: 8, align: "center" }, [
            ui.field({ key: `telegram-${field}-input`, w: FIELD, dir: "ltr", invalid: failed != null, ...props }),
            button,
        ]);
        if (!failed) {
            return line;
        }
        return ui.col({ gap: 6, align: "end" }, [
            line,
            ui.text(failed, { ...ALERT, key: `telegram-${field}-error`, size: 12, lineHeight: 16, maxW: 300 }),
        ]);
    }

    function tokenControl(info, locked) {
        const typed = token.Text().trim() !== "";
        const sending = state.change.status === "sending" && state.change.field === "token";
        const label = I18n.T(typed || !info.hasToken ? "save" : "remove");
        return control(
            "token",
            {
                editor: token,
                label: I18n.T("token.title"),
                placeholder: I18n.T(info.hasToken ? "token.saved" : "token.placeholder"),
                secure: true,
                disabled: locked,
                onSubmit: saveToken,
            },
            ui.button({
                key: "telegram-token-save",
                text: label,
                variant: typed ? "neutral" : "ghost",
                loading: sending,
                disabled: locked || (!typed && !info.hasToken),
                onPress: typed ? saveToken : removeToken,
            })
        );
    }

    function groupControl(locked) {
        const changed = group.Text().trim() !== filled;
        return control(
            "group",
            {
                editor: group,
                label: I18n.T("group.title"),
                placeholder: "-1001234567890",
                disabled: locked,
                onSubmit: saveGroup,
            },
            ui.button({
                key: "telegram-group-save",
                text: I18n.T("save"),
                variant: changed ? "neutral" : "ghost",
                loading: state.change.status === "sending" && state.change.field === "group",
                disabled: locked || !changed,
                onPress: saveGroup,
            })
        );
    }

    function statusLines(status) {
        if (status.type === "connecting") {
            return [ui.text(I18n.T("status.connecting"), NOTE)];
        }
        if (status.type === "standby") {
            return [ui.text(I18n.T("status.standby"), NOTE)];
        }
        if (status.type === "failed") {
            return [ui.text(status.message, ALERT)];
        }
        if (status.type !== "connected") {
            return [];
        }
        if (!status.group) {
            return [ui.text(I18n.T("status.bot", { bot: status.bot }), NOTE)];
        }
        const key = status.topics ? "status.topics" : "status.connected";
        const lines = [ui.text(I18n.T(key, { bot: status.bot, group: status.group }), NOTE)];
        if (status.limited) {
            lines.push(ui.text(I18n.T("status.limited"), { ...NOTE, color: "status-warning" }));
        }
        if (!status.topics) {
            lines.push(ui.text(I18n.T("status.topicsOff"), NOTE));
        }
        return lines;
    }

    function page() {
        if (state.server.status === "unread") {
            task.delay(0, begin);
        }
        if (state.server.status === "failed") {
            return ui.col({ key: "telegram-section", w: "full", gap: 12, align: "start" }, [
                ui.text(state.server.message, ALERT),
                ui.button({
                    key: "telegram-retry",
                    text: I18n.T("retry"),
                    variant: "neutral",
                    onPress: () => dispatch({ type: "refresh" }),
                }),
            ]);
        }
        const info = machine.info(state);
        if (!info) {
            return ui.row({ key: "telegram-section", w: "full", py: 24, center: true }, [ui.loader({ size: 20 })]);
        }
        const locked = !Server.CanWrite() || state.change.status === "sending";
        const rows = [
            ui.settingsRow(
                { id: "telegram-enabled", title: I18n.T("enabled.title"), description: I18n.T("enabled.description") },
                ui.switch({
                    key: "telegram-enabled-switch",
                    label: I18n.T("enabled.title"),
                    checked: info.enabled && info.hasToken,
                    disabled: locked || !info.hasToken,
                    onChange: (event) =>
                        dispatch({ type: "change", field: "enabled", patch: { enabled: event.checked === true } }),
                })
            ),
            ui.settingsRow(
                { id: "telegram-token", title: I18n.T("token.title"), description: I18n.T("token.description") },
                tokenControl(info, locked)
            ),
            ui.settingsRow(
                { id: "telegram-group", title: I18n.T("group.title"), description: I18n.T("group.description") },
                groupControl(locked)
            ),
        ];
        const failed = state.change.status === "failed" && state.change.field === "enabled" ? state.change.message : null;
        return ui.col({ key: "telegram-section", w: "full", gap: 16 }, [
            ui.settingsList({ key: "telegram-list" }, rows),
            ...(failed ? [ui.text(failed, ALERT)] : []),
            ...statusLines(info.status),
        ]);
    }

    ctx.AddSettingsPage({
        id: "telegram",
        icon: "telegram",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [
            {
                id: "telegram-enabled",
                title: I18n.T("enabled.title"),
                description: I18n.T("enabled.description"),
                keywords: "telegram bot group phone chat remote control",
            },
            {
                id: "telegram-token",
                title: I18n.T("token.title"),
                description: I18n.T("token.description"),
                keywords: "telegram botfather",
            },
            {
                id: "telegram-group",
                title: I18n.T("group.title"),
                description: I18n.T("group.description"),
                keywords: "telegram chat id",
            },
        ],
        render: (view) =>
            view.Memo("page", `${rev.Version()}|${token.Version()}|${group.Version()}`, () => page()),
        renderActions: () =>
            ui.button({
                key: "telegram-botfather",
                text: I18n.T("botfather"),
                variant: "ghost",
                onPress: () => System.OpenExternal("https://t.me/BotFather"),
            }),
    });
});
