/** Native acknowledgements prevent returning success before the debugger is ready. */
export async function control(
  message,
  connection,
  current,
  targets,
  headers,
  reset,
) {
  const { kind, id, sessionId, rule } = message;
  try {
    if (kind === "reset") {
      await reset();
    } else {
      const state = await targets.state();
      const target = Object.values(state.targets).find(
        (t) => t.pageSession === sessionId,
      );
      if (typeof sessionId !== "string") throw Error("Missing header session");
      if (!current()) return;
      if (rule) {
        if (!target) throw Error("Page session expired. Call list_pages again");
        await headers.set(target.tabId, rule, current);
      } else if (target) {
        // Detaching a target already removed its subscriptions.
        await headers.clear(target.tabId);
      }
    }
    if (current()) connection.postMessage({ kind: "ack", id });
  } catch (error) {
    if (current())
      connection.postMessage({ kind: "ack", id, error: error.message });
    throw error;
  }
}
