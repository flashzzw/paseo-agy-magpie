import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AgyMagpieSettingsScreen } from "./client/settings";

export default function contribute(client: PluginClientContext) {
  return client.addSettingsScreen({
    id: "settings",
    title: "Antigravity · Magpie",
    icon: "Brain",
    Component: AgyMagpieSettingsScreen,
  });
}
