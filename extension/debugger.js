// A target can still be marked attached by another debugger after ours is gone.
// Treat only Chrome's explicit confirmation for this very tab as cleanup.
export function sessionGone(error, tabId) {
  return (
    error.message ===
      `Debugger is not attached to the tab with id: ${tabId}.` ||
    error.message === `No tab with given id ${tabId}.`
  );
}

export async function detachDebugger(api, tabId) {
  try {
    await api.debugger.detach({ tabId });
  } catch (error) {
    if (!sessionGone(error, tabId)) throw error;
  }
}
