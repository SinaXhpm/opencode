// Settings > Telegram: what the server last said, and the one change on its way there. `step` takes the state and an
// event and gives the next state with the effects to run. A request carries the attempt that sent it, so an answer
// that comes after a newer request, or after the window moved to another server, changes nothing.
//
// server: unread | reading { attempt, info? } | ready { info } | failed { message }
// change: idle | sending { attempt, field } | failed { field, message }

const machine = {};

machine.create = function () {
    return { attempts: 0, server: { status: "unread" }, change: { status: "idle" } };
};

function read(state, info) {
    const attempt = state.attempts + 1;
    return [{ ...state, attempts: attempt, server: { status: "reading", attempt, info } }, [{ type: "read", attempt }]];
}

machine.step = function (state, event) {
    const { server, change } = state;
    switch (event.type) {
        case "shown":
            return server.status === "unread" ? read(state) : [state, []];
        // The server's settings or its connection to Telegram changed; what shows stays until the answer.
        case "refresh":
            return server.status === "unread" ? [state, []] : read(state, machine.info(state));
        case "server.switched":
            return server.status === "unread" ? [state, []] : read({ ...state, change: { status: "idle" } });
        case "read.done":
            if (server.status !== "reading" || server.attempt !== event.attempt) {
                return [state, []];
            }
            return [{ ...state, server: { status: "ready", info: event.info } }, []];
        case "read.failed":
            if (server.status !== "reading" || server.attempt !== event.attempt) {
                return [state, []];
            }
            return [{ ...state, server: { status: "failed", message: event.message } }, []];
        case "change": {
            if (change.status === "sending" || !machine.info(state)) {
                return [state, []];
            }
            const attempt = state.attempts + 1;
            return [
                { ...state, attempts: attempt, change: { status: "sending", attempt, field: event.field } },
                [{ type: "send", attempt, patch: event.patch }],
            ];
        }
        case "change.done": {
            if (change.status !== "sending" || change.attempt !== event.attempt) {
                return [state, []];
            }
            const saved = { type: "saved", field: change.field };
            const next = { ...state, change: { status: "idle" } };
            // The server said something new while the change was on its way, such as that the bot connected. That is
            // newer than this answer, or older than the change, so only another read tells.
            if (server.status === "reading") {
                const [reading, effects] = read(next, event.info);
                return [reading, [saved, ...effects]];
            }
            return [{ ...next, server: { status: "ready", info: event.info } }, [saved]];
        }
        case "change.failed":
            if (change.status !== "sending" || change.attempt !== event.attempt) {
                return [state, []];
            }
            return [{ ...state, change: { status: "failed", field: change.field, message: event.message } }, []];
        case "edited":
            if (change.status !== "failed" || change.field !== event.field) {
                return [state, []];
            }
            return [{ ...state, change: { status: "idle" } }, []];
        default:
            return [state, []];
    }
};

// What the server last said, also while it is read again.
machine.info = function (state) {
    return state.server.status === "ready" || state.server.status === "reading" ? state.server.info : undefined;
};

module.exports = machine;
