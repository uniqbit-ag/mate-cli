import { COMPANION_DIGEST_PATTERN, COMPANION_PARAM } from "@uniqbit/mate-core/studio";

export const THEME_STORAGE_KEY = "mate-studio-theme";
export const COMPANION_STORAGE_KEY = "mate-studio-companion";
export const VAULT_TREE_STORAGE_KEY = "mate-studio-vault-tree";
export const RAIL_STORAGE_KEY = "mate-studio-rail";
export const PANEL_WIDE_STORAGE_KEY = "mate-studio-panel-wide";

/**
 * Runs in `<head>` before first paint. A server-rendered document arrives with
 * its markup already in place, so a remembered appearance applied after load
 * would paint the other one first and then repaint (so would a collapsed sidebar or a widened panel), and a remembered companion
 * restored after load would paint the picker before leaving it.
 *
 * The restore names the companion in the URL and reloads, because the URL is
 * what the server answers. A companion parameter that is present and empty is
 * a deliberate "no companion" and is left alone, so the redirect cannot loop
 * and the picker stays reachable.
 */
export const STUDIO_PREPAINT_SCRIPT = `(function () {
  try {
    var chosen = localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});
    if (chosen === "dark" || chosen === "light") {
      document.documentElement.setAttribute("data-theme", chosen);
    }
    if (localStorage.getItem(${JSON.stringify(VAULT_TREE_STORAGE_KEY)}) === "hidden") {
      document.documentElement.setAttribute("data-vault-tree", "hidden");
    }
    if (localStorage.getItem(${JSON.stringify(RAIL_STORAGE_KEY)}) === "min") {
      document.documentElement.setAttribute("data-rail", "min");
    }
    if (localStorage.getItem(${JSON.stringify(PANEL_WIDE_STORAGE_KEY)}) === "1") {
      document.documentElement.setAttribute("data-panel-wide", "");
    }
  } catch (error) {
    /* a blocked web store only costs the preference, never the page */
  }

  try {
    var params = new URLSearchParams(location.search);
    var last = localStorage.getItem(${JSON.stringify(COMPANION_STORAGE_KEY)});
    if (!params.has(${JSON.stringify(COMPANION_PARAM)}) && ${String(COMPANION_DIGEST_PATTERN)}.test(last || "")) {
      params.set(${JSON.stringify(COMPANION_PARAM)}, last);
      location.replace(location.pathname + "?" + params.toString());
    }
  } catch (error) {
    /* a blocked web store only costs the restore, never the page */
  }
})();`;
