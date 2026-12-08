import type { PluginClientContext } from "@getpaseo/plugin/client";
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
  ];

  return () => {
    for (const remove of cleanups) {
      remove();
    }
  };
}
