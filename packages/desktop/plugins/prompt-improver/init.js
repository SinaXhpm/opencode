// Improve prompt: a button in the composer's toolbar that opens the message laid out again, with matching files to add
// and short questions for what is missing. It all runs on this machine; only Improve with AI asks a model, the one
// picked for it, and nothing reaches the composer before the user takes it.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

let _controller = null;

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Composer = ctx.GetService("Composer");
    const Toast = ctx.GetService("Toast");
    // One field per question the dialog can ask, created here since a hot reload matches editors by order.
    const editors = {
        error: ctx.CreateEditor(""),
        where: ctx.CreateEditor(""),
        expected: ctx.CreateEditor(""),
        measure: ctx.CreateEditor(""),
    };
    const changed = ctx.CreateSignal();
    const model = ctx.GetService("Store").Value("model", "");

    let controller = null;
    function getController() {
        if (controller === null) {
            _controller = _controller || require("./controller.js");
            controller = _controller.create({
                I18n,
                Composer,
                Toast,
                Dialog: ctx.GetService("Dialog"),
                Server: ctx.GetService("Server"),
                Sessions: ctx.GetService("Sessions"),
                Models: ctx.GetService("Models"),
                Workspace: ctx.GetService("Workspace"),
                Browser: ctx.GetService("Browser"),
                editors,
                changed,
                model,
            });
        }
        return controller;
    }

    ctx.AddCommand({
        id: "open",
        title: I18n.T("command.title"),
        description: I18n.T("command.description"),
        keywords: "improve optimize rewrite prompt message structure tokens",
        section: "session",
        bind: "mod+shift+i",
        editable: true,
        enabled: () => Composer.Active(),
        run: () => getController().open(),
    });

    ctx.AddSlot({
        id: "button",
        at: "composer.toolbar",
        render: (view) =>
            view.Memo("prompt-improver", I18n.Locale().id, () =>
                ui.iconButton({
                    key: "prompt-improver-button",
                    icon: "improve",
                    label: I18n.T("command.title"),
                    help: I18n.T("command.title"),
                    keybind: "prompt-improver.open",
                    onPress: () => getController().open(),
                })
            ),
    });

    ctx.AddDialog({
        id: "improve",
        title: I18n.T("title"),
        size: "large",
        render: (view) => (controller === null ? null : controller.render(view)),
        onDismiss: () => controller?.dismissed(),
    });
});
