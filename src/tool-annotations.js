// MCP tool annotations (hints for clients such as Pill's ToolPolicy).
// Read-only tools only observe Dia; everything else changes browser state.
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const local = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const destructive = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
const openWorld = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

export const TOOL_ANNOTATIONS = Object.freeze({
  dia_profiles: { title: 'List Dia profiles and tabs', ...readOnly },
  dia_windows: { title: 'List Dia windows and owners', ...readOnly },
  dia_page_state: { title: 'Read page state', ...readOnly },
  dia_screenshot: { title: 'Capture a screenshot', ...readOnly },
  dia_profile_focus: { title: 'Focus a Dia profile', ...local },
  dia_tab_focus: { title: 'Focus a tab', ...local },
  dia_tab_activate: { title: 'Select a tab in its window', ...local },
  dia_window_create: { title: 'Open an agent window', ...local },
  dia_tab_create: { title: 'Open a tab', ...local },
  dia_window_close: { title: 'Close an agent window', ...destructive },
  dia_tab_close: { title: 'Close a tab', ...destructive },
  dia_tab_recreate: { title: 'Recreate an unresponsive tab', ...destructive },
  dia_navigate: { title: 'Navigate a tab', ...openWorld },
  dia_evaluate: { title: 'Run JavaScript in a page', ...openWorld },
  dia_tab_execute: { title: 'Run JavaScript through Dia scripting', ...openWorld },
  dia_cdp: { title: 'Send a CDP command', ...openWorld },
  dia_upload: { title: 'Upload files to a page', ...openWorld }
});

// Wraps a tool registrar so each registered tool carries its annotations.
export function annotateTools(registrar, annotations = TOOL_ANNOTATIONS) {
  return { tool(name, ...rest) {
    const registered = registrar.tool(name, ...rest);
    const hints = annotations[name];
    if (hints && typeof registered?.update === 'function') {
      const { title, ...rest } = hints;
      registered.update({ title, annotations: { title, ...rest } });
    }
    return registered;
  } };
}
