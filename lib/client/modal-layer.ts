/**
 * Counts open alert dialogs so parent overlays (Settings, the project
 * picker) can defer their Escape/Tab handling to the topmost dialog
 * instead of closing or clearing state underneath it. Module-level by
 * design: any layer can check it without prop drilling.
 */
let openAlertDialogCount = 0;

/** Registers one open alert dialog; returns an idempotent unregister. */
export function registerAlertDialog(): () => void {
  openAlertDialogCount += 1;
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    openAlertDialogCount = Math.max(0, openAlertDialogCount - 1);
  };
}

export function hasOpenAlertDialog(): boolean {
  return openAlertDialogCount > 0;
}
