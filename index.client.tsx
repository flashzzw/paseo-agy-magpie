import type { PluginClientContext } from "@getpaseo/plugin/client";
import { refreshRpc } from "./shared/rpc";
import { messages } from "./client/messages";
import { AgyMagpieSettingsScreen } from "./client/settings";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addSettingsScreen({
      id: "settings",
      title: messages.message("pluginTitle"),
      icon: "Brain",
      Component: AgyMagpieSettingsScreen,
    }),
    client.addCommandCenterItem({
      id: "open-settings",
      title: messages.message("commandOpenSettings"),
      icon: "Brain",
      context: "global",
      keywords: ["antigravity", "magpie", "agy", "settings", "gateway"],
      onSelect({ openSettings }) {
        openSettings("settings");
      },
    }),
    client.addCommandCenterItem({
      id: "refresh-catalog",
      title: messages.message("commandRefreshCatalog"),
      icon: "RefreshCw",
      context: "global",
      keywords: ["antigravity", "magpie", "agy", "models", "catalog", "refresh"],
      async onSelect({ rpc, openSettings }) {
        try {
          const status = await rpc(refreshRpc, {});
          if (status.lastError) {
            // Surface gateway/catalog refresh failures directly on the settings screen.
            openSettings("settings");
          }
        } catch {
          // If unmanaged or misconfigured, guide the user straight to the settings surface.
          openSettings("settings");
        }
      },
    }),
  ];

  return () => {
    for (const remove of cleanups) {
      remove();
    }
  };
}
