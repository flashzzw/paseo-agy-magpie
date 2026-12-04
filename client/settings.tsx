import { useState } from "react";
import { Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
} from "@getpaseo/plugin/client/ui";
import { agyMagpieSettings, settingsSchema, type AgyMagpieSettings } from "../shared/settings";

type FieldKey = keyof AgyMagpieSettings;
type Draft = Record<FieldKey, string>;

interface FieldSpec {
  key: FieldKey;
  label: string;
  hint: string;
  placeholder?: string;
  secure?: boolean;
}

const FIELDS: readonly FieldSpec[] = [
  { key: "gatewayUrl", label: "Magpie 网关地址", placeholder: "http://<magpie-host>:8790", hint: "Magpie /v1/models 的基地址，不含路径。必填。" },
  { key: "keyFile", label: "网关密钥文件", placeholder: "~/.config/paseo/agy-magpie.key", hint: "只保存文件路径，不保存密钥。文件内为一行原始 token，建议权限 0600。" },
  { key: "settingsFile", label: "magpie-settings.json", placeholder: "~/.gemini/antigravity-cli/magpie-settings.json", hint: "AGY 使用的 Magpie 设置文件，用于计算模型交集。" },
  { key: "agyBinary", label: "AGY 可执行文件", placeholder: "~/.local/bin/agy", hint: "留空时 Linux 用 ~/.local/bin/agy，Windows 用 %LOCALAPPDATA%\\agy\\bin\\agy.exe。" },
  { key: "pythonBinary", label: "Python 解释器", placeholder: "/usr/bin/python3", hint: "留空时 Linux 用 /usr/bin/python3，Windows 用 python.exe。需 Python 3.10+。" },
  { key: "profileDir", label: "AGY profile 目录", placeholder: "~/.local/share/paseo/antigravity-acp/profile", hint: "留空时 Linux 使用该默认目录，Windows 使用 AGY 默认数据目录。" },
  { key: "appDataDir", label: "appDataDir", placeholder: "antigravity-acp", hint: "单个目录名，默认 antigravity-acp。" },
  { key: "upstreamTimeoutSeconds", label: "上游总时限（秒）", placeholder: "300", hint: "单次生成到 Magpie 的总时限，默认 300。" },
  { key: "heartbeatSeconds", label: "SSE 心跳间隔（秒）", placeholder: "10", hint: "等待上游时发送的本地 SSE 心跳间隔，默认 10。" },
];

function useAgySettings() {
  return useSettings(agyMagpieSettings);
}

type AgyHook = typeof useAgySettings;
type AgySettingsState = ReturnType<AgyHook>;

function toDraft(values: AgyMagpieSettings): Draft {
  return {
    gatewayUrl: values.gatewayUrl,
    keyFile: values.keyFile,
    settingsFile: values.settingsFile,
    agyBinary: values.agyBinary,
    pythonBinary: values.pythonBinary,
    profileDir: values.profileDir,
    appDataDir: values.appDataDir,
    upstreamTimeoutSeconds: String(values.upstreamTimeoutSeconds),
    heartbeatSeconds: String(values.heartbeatSeconds),
  };
}

function parseDraft(draft: Draft): unknown {
  return {
    gatewayUrl: draft.gatewayUrl,
    keyFile: draft.keyFile,
    settingsFile: draft.settingsFile,
    agyBinary: draft.agyBinary,
    pythonBinary: draft.pythonBinary,
    profileDir: draft.profileDir,
    appDataDir: draft.appDataDir,
    upstreamTimeoutSeconds: Number(draft.upstreamTimeoutSeconds),
    heartbeatSeconds: Number(draft.heartbeatSeconds),
  };
}

export function AgyMagpieSettingsScreen(props: PluginSurfaceProps) {
  return <SettingsContent key={props.host.id} {...props} />;
}

function SettingsContent({ theme, layout }: PluginSurfaceProps) {
  const settings = useAgySettings();
  const muted = { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 20 };
  const padding = layout.compact ? 16 : 24;

  if (settings.status === "loading") {
    return (
      <View style={{ padding, backgroundColor: theme.colors.surface0 }}>
        <Text style={muted}>正在读取设置…</Text>
      </View>
    );
  }

  if (settings.status === "error") {
    return (
      <View style={{ gap: 12, padding, backgroundColor: theme.colors.surface0 }}>
        <Text style={muted}>无法读取设置：{settings.error}</Text>
        <SettingsAction label="重新读取" actionLabel="重试" onPress={() => { void settings.reload(); }} />
      </View>
    );
  }

  if (settings.status === "invalid") {
    return (
      <View style={{ gap: 12, padding, backgroundColor: theme.colors.surface0 }}>
        <Text style={muted}>已保存的设置无效：{settings.error}</Text>
        <SettingsAction label="恢复默认设置" hint="将清除无效内容并写入默认值。" actionLabel="重置" onPress={() => { void settings.reset(); }} />
        <SettingsAction label="重新读取" actionLabel="重试" onPress={() => { void settings.reload(); }} />
      </View>
    );
  }

  return <SettingsContentReady key={settings.revision} theme={theme} layout={layout} settings={settings} />;
}

function SettingsContentReady({
  theme,
  layout,
  settings,
}: {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  settings: AgySettingsState;
}) {
  if (settings.status !== "ready") return null;
  return <ReadyForm key={settings.revision} theme={theme} layout={layout} state={settings} />;
}

function ReadyForm({
  theme,
  layout,
  state,
}: {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  state: Extract<AgySettingsState, { status: "ready" }>;
}) {
  const values = state.values;
  const [draft, setDraft] = useState(() => toDraft(values));
  const [error, setError] = useState(null as string | null);
  const muted = { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 20 };
  const heading = { color: theme.colors.foreground, fontSize: layout.compact ? 16 : 18 };

  const update = (key: FieldKey, text: string) => setDraft((current) => ({ ...current, [key]: text }));

  const onSave = async () => {
    const parsed = settingsSchema.safeParse(parseDraft(draft));
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "设置无效");
      return;
    }
    setError(null);
    if (await state.save(parsed.data, state.revision)) setDraft(toDraft(parsed.data));
  };

  return (
    <View style={{ gap: layout.compact ? 20 : 24, padding: layout.compact ? 16 : 24, backgroundColor: theme.colors.surface0 }}>
      <SettingsSection title="Antigravity · Magpie">
        <Text style={heading}>连接 Magpie 网关</Text>
        <Text style={muted}>
          本插件以新的 provider「Antigravity · Magpie」出现，从 Magpie 读取模型与推理档位，再通过本机 agy acp 运行。密钥只保存文件路径。
        </Text>
      </SettingsSection>

      <SettingsSection title="连接设置">
        <SettingsCard>
          {FIELDS.map((field) => (
            <SettingsInput
              key={field.key}
              label={field.label}
              placeholder={field.placeholder}
              hint={field.hint}
              initialValue={draft[field.key]}
              onChangeText={(text: string) => update(field.key, text)}
              disabled={state.saving}
              secureTextEntry={field.secure ?? false}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="保存">
        <SettingsCard>
          <SettingsAction
            label="写入适配器配置"
            hint="保存后刷新该 provider 的模型目录，新会话使用新配置；已打开会话需重开。"
            actionLabel={state.saving ? "保存中…" : "保存"}
            onPress={() => { void onSave(); }}
            disabled={state.saving}
            error={error ?? state.saveError}
          />
          <SettingsAction
            label="重新读取"
            hint="放弃当前草稿改动，重新读取已保存的设置。"
            actionLabel="重新读取"
            onPress={() => { void state.reload(); }}
            disabled={state.saving}
          />
          <SettingsAction
            label="恢复默认"
            hint="将设置重置为默认值。"
            actionLabel="重置"
            onPress={() => { void state.reset(); }}
            disabled={state.saving}
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
