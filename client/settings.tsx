import { useState } from "react";
import { Text, View } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import {
  applyRpc,
  refreshRpc,
  restoreRpc,
  statusRpc,
  type ManagementMode,
  type ManagerStatus,
} from "../shared/rpc";
import { agyMagpieSettings, settingsSchema, type AgyMagpieSettings } from "../shared/settings";

type TextFieldKey = Exclude<keyof AgyMagpieSettings, "autoRefreshEnabled">;
type TextDraft = Record<TextFieldKey, string>;

interface FieldSpec {
  key: TextFieldKey;
  label: string;
  hint: string;
  placeholder?: string;
}

const ADAPTER_FIELDS: readonly FieldSpec[] = [
  {
    key: "gatewayUrl",
    label: "Magpie 网关地址",
    placeholder: "http://<magpie-host>:8790",
    hint: "Magpie /v1/models 的基地址，不含路径。必填。",
  },
  {
    key: "keyFile",
    label: "网关密钥文件",
    placeholder: "~/.config/paseo/agy-magpie.key",
    hint: "只保存文件路径，不保存密钥。文件内为一行原始 token，建议权限 0600。",
  },
  {
    key: "settingsFile",
    label: "magpie-settings.json",
    placeholder: "~/.gemini/antigravity-cli/magpie-settings.json",
    hint: "AGY 使用的 Magpie 设置文件，用于计算模型交集。",
  },
  {
    key: "agyBinary",
    label: "AGY 可执行文件",
    placeholder: "~/.local/bin/agy",
    hint: "留空时 Linux 用 ~/.local/bin/agy，Windows 用 %LOCALAPPDATA%\\agy\\bin\\agy.exe。",
  },
  {
    key: "pythonBinary",
    label: "Python 解释器",
    placeholder: "/usr/bin/python3",
    hint: "留空时 Linux 用 /usr/bin/python3，Windows 用 python.exe。需 Python 3.10+。",
  },
  {
    key: "profileDir",
    label: "AGY profile 目录",
    placeholder: "~/.local/share/paseo/antigravity-acp/profile",
    hint: "留空时 Linux 使用该默认目录，Windows 使用 AGY 默认数据目录。",
  },
  {
    key: "appDataDir",
    label: "appDataDir",
    placeholder: "antigravity-acp",
    hint: "单个目录名，默认 antigravity-acp。",
  },
  {
    key: "upstreamTimeoutSeconds",
    label: "上游总时限（秒）",
    placeholder: "300",
    hint: "单次生成到 Magpie 的总时限，默认 300。",
  },
  {
    key: "heartbeatSeconds",
    label: "SSE 心跳间隔（秒）",
    placeholder: "10",
    hint: "等待上游时发送的本地 SSE 心跳间隔，默认 10。",
  },
];

const MODE_LABELS: Record<ManagementMode, string> = {
  unmanaged: "未接管（使用 Paseo 现有配置）",
  active: "已接管内置 Antigravity",
  outdated: "已接管，但配置或版本待同步",
  external_override: "内置 antigravity.command 已被外部修改",
};

function errorText(error: unknown): string | undefined {
  return error instanceof Error ? error.message : error ? "操作失败，请重试。" : undefined;
}

function useAgySettings() {
  return useSettings(agyMagpieSettings);
}

type AgySettingsState = ReturnType<typeof useAgySettings>;

function toTextDraft(values: AgyMagpieSettings): TextDraft {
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
    refreshIntervalSeconds: String(values.refreshIntervalSeconds),
  };
}

function parseDraft(draft: TextDraft, autoRefreshEnabled: boolean): unknown {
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
    autoRefreshEnabled,
    refreshIntervalSeconds: Number(draft.refreshIntervalSeconds),
  };
}

function formatCommand(command: readonly string[] | null): string {
  return command && command.length > 0 ? command.join(" ") : "（默认内置 agy acp）";
}

function formatBackupHint(status: ManagerStatus): string {
  if (!status.backup) {
    return "将清除插件写入的 antigravity.command，恢复 Paseo 默认内置 agy acp。";
  }
  if (status.backup.previousCommand) {
    return `将恢复为接管前保存的命令：${status.backup.previousCommand.join(" ")}`;
  }
  return "接管前未配置自定义 command，还原后将恢复为 Paseo 默认内置 agy acp。";
}

export function AgyMagpieSettingsScreen(props: PluginSurfaceProps) {
  return <SettingsContent key={props.host.id} {...props} />;
}

function SettingsContent({ host, theme, layout }: PluginSurfaceProps) {
  const settings = useAgySettings();
  const statusCall = useRpc(statusRpc);
  const applyCall = useRpc(applyRpc);
  const restoreCall = useRpc(restoreRpc);
  const refreshCall = useRpc(refreshRpc);
  const cache = useQueryClient();

  const queryKey = ["agy-magpie", host.id, "status"];
  const statusQuery = useQuery({
    queryKey,
    queryFn: () => statusCall({}),
    retry: false,
    refetchOnWindowFocus: false,
  });

  const setStatus = (next: ManagerStatus) => cache.setQueryData(queryKey, next);

  const applyMutation = useMutation({
    mutationFn: (input: { force?: boolean }) => applyCall(input),
    onSuccess: setStatus,
  });

  const restoreMutation = useMutation({
    mutationFn: (target: "backup" | "default") => restoreCall({ target }),
    onSuccess: setStatus,
  });

  const refreshMutation = useMutation({
    mutationFn: () => refreshCall({}),
    onSuccess: setStatus,
  });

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
        <SettingsAction
          label="重新读取"
          actionLabel="重试"
          onPress={() => {
            void settings.reload();
          }}
        />
      </View>
    );
  }

  if (settings.status === "invalid") {
    return (
      <View style={{ gap: 12, padding, backgroundColor: theme.colors.surface0 }}>
        <Text style={muted}>已保存的设置无效：{settings.error}</Text>
        <SettingsAction
          label="恢复默认设置"
          hint="将清除无效内容并写入默认值。"
          actionLabel="重置"
          onPress={() => {
            void settings.reset();
          }}
        />
        <SettingsAction
          label="重新读取"
          actionLabel="重试"
          onPress={() => {
            void settings.reload();
          }}
        />
      </View>
    );
  }

  const busy =
    settings.saving ||
    applyMutation.isPending ||
    restoreMutation.isPending ||
    refreshMutation.isPending;

  const actionError =
    errorText(applyMutation.error) ??
    errorText(restoreMutation.error) ??
    errorText(refreshMutation.error);

  const clearActionErrors = () => {
    applyMutation.reset();
    restoreMutation.reset();
    refreshMutation.reset();
  };

  return (
    <ReadySettingsView
      key={settings.revision}
      theme={theme}
      layout={layout}
      settingsState={settings}
      status={statusQuery.data}
      statusLoading={statusQuery.isLoading}
      statusError={errorText(statusQuery.error)}
      busy={busy}
      applying={applyMutation.isPending}
      restoring={restoreMutation.isPending}
      refreshing={refreshMutation.isPending}
      actionError={actionError}
      onReloadStatus={() => {
        clearActionErrors();
        void statusQuery.refetch();
      }}
      onApply={async (force = false) => {
        clearActionErrors();
        await applyMutation.mutateAsync({ force });
      }}
      onRestore={(target) => {
        clearActionErrors();
        restoreMutation.mutate(target);
      }}
      onRefresh={() => {
        clearActionErrors();
        refreshMutation.mutate();
      }}
    />
  );
}

function ReadySettingsView({
  theme,
  layout,
  settingsState,
  status,
  statusLoading,
  statusError,
  busy,
  applying,
  restoring,
  refreshing,
  actionError,
  onReloadStatus,
  onApply,
  onRestore,
  onRefresh,
}: {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  settingsState: Extract<AgySettingsState, { status: "ready" }>;
  status: ManagerStatus | undefined;
  statusLoading: boolean;
  statusError: string | undefined;
  busy: boolean;
  applying: boolean;
  restoring: boolean;
  refreshing: boolean;
  actionError: string | undefined;
  onReloadStatus(): void;
  onApply(force?: boolean): Promise<void>;
  onRestore(target: "backup" | "default"): void;
  onRefresh(): void;
}) {
  const values = settingsState.values;
  const [draft, setDraft] = useState(() => toTextDraft(values));
  const [autoRefresh, setAutoRefresh] = useState(values.autoRefreshEnabled);
  const [formError, setFormError] = useState<string | null>(null);

  const muted = { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 20 };
  const padding = layout.compact ? 16 : 24;

  const updateField = (key: TextFieldKey, text: string) => {
    setDraft((current) => ({ ...current, [key]: text }));
  };

  const isDirty = (next: AgyMagpieSettings): boolean =>
    next.gatewayUrl !== values.gatewayUrl ||
    next.keyFile !== values.keyFile ||
    next.settingsFile !== values.settingsFile ||
    next.agyBinary !== values.agyBinary ||
    next.pythonBinary !== values.pythonBinary ||
    next.profileDir !== values.profileDir ||
    next.appDataDir !== values.appDataDir ||
    next.upstreamTimeoutSeconds !== values.upstreamTimeoutSeconds ||
    next.heartbeatSeconds !== values.heartbeatSeconds ||
    next.autoRefreshEnabled !== values.autoRefreshEnabled ||
    next.refreshIntervalSeconds !== values.refreshIntervalSeconds;

  const validateAndSave = async (skipIfUnchanged = false): Promise<boolean> => {
    const parsed = settingsSchema.safeParse(parseDraft(draft, autoRefresh));
    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message ?? "设置无效");
      return false;
    }
    setFormError(null);
    if (skipIfUnchanged && !isDirty(parsed.data)) {
      return true;
    }
    const saved = await settingsState.save(parsed.data, settingsState.revision);
    if (saved) {
      setDraft(toTextDraft(parsed.data));
      setAutoRefresh(parsed.data.autoRefreshEnabled);
    }
    return saved;
  };

  const onSaveOnly = async () => {
    if (await validateAndSave(false)) {
      onReloadStatus();
    }
  };

  const onSaveAndApply = async (force = false) => {
    const saved = await validateAndSave(true);
    if (!saved) return;
    try {
      await onApply(force);
    } catch {
      // Mutation state already exposes the error message.
    }
  };

  const hasCustomBackup = Boolean(status?.backup?.previousCommand);
  const mode = status?.mode ?? "unmanaged";
  const applyLabel =
    mode === "external_override"
      ? "重新接管内置 Antigravity"
      : status?.managed
        ? "保存并重新应用"
        : "保存并接管内置 Antigravity";

  return (
    <View style={{ gap: layout.compact ? 20 : 24, padding, backgroundColor: theme.colors.surface0 }}>
      <SettingsSection title="托管状态">
        <Text style={muted}>
          本插件托管 Paseo 内置 Antigravity 的启动命令（agents.providers.antigravity.command），通过本机 Python 适配器连接 Magpie 网关并后台刷新模型目录。既有 Antigravity 会话可直接沿用，随时可一键还原。
        </Text>
        <SettingsCard>
          <SettingsRow
            label={statusLoading ? "正在读取托管状态…" : status ? MODE_LABELS[status.mode] : "无法获取状态"}
            hint={status ? `当前 command：${formatCommand(status.currentCommand)}` : undefined}
            error={statusError ?? actionError ?? status?.lastError}
          />
          {status?.catalog && (
            <SettingsRow
              label={`已探测到 ${status.catalog.modelCount} 个模型`}
              hint={
                `默认模型：${status.catalog.defaultModel ?? "无"}` +
                (status.lastRefreshedAt
                  ? ` · 上次刷新：${new Date(status.lastRefreshedAt).toLocaleString()}`
                  : "")
              }
            />
          )}
          <SettingsAction
            label={applyLabel}
            hint={
              mode === "external_override"
                ? "检测到内置 antigravity.command 已被外部修改；确认后会重新写入本插件托管的命令并保留原始备份。"
                : "会先检查 Python 与 agy 可执行文件，写入 adapter.json（0600），更新内置 antigravity.command，并刷新模型目录。"
            }
            actionLabel={applying ? "应用中…" : mode === "external_override" ? "重新接管" : "应用"}
            onPress={() => {
              void onSaveAndApply(mode === "external_override");
            }}
            disabled={busy}
            error={formError ?? settingsState.saveError}
          />
          <SettingsAction
            label="立即刷新模型目录"
            hint="立即向 Magpie 查询最新模型快照，并刷新 Paseo 内置 Antigravity 目录。"
            actionLabel={refreshing ? "刷新中…" : "立即刷新"}
            onPress={onRefresh}
            disabled={busy || !status?.managed}
          />
          <SettingsAction
            label={hasCustomBackup ? "一键还原接管前配置" : "一键还原内置 Antigravity"}
            hint={status ? formatBackupHint(status) : "恢复接管前的 antigravity.command 配置。"}
            actionLabel={restoring ? "还原中…" : "一键还原"}
            onPress={() => onRestore("backup")}
            disabled={busy || !status?.canRestore}
          />
          {hasCustomBackup && (
            <SettingsAction
              label="恢复 Paseo 默认内置（清除 command）"
              hint="放弃接管前记录的旧自定义命令，直接移除 antigravity.command 覆盖，回到默认内置 agy acp。"
              actionLabel={restoring ? "处理中…" : "恢复默认"}
              onPress={() => onRestore("default")}
              disabled={busy || !status?.canRestore}
            />
          )}
          {statusError && (
            <SettingsAction
              label="重新读取状态"
              actionLabel="重试"
              onPress={onReloadStatus}
              disabled={busy}
            />
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="后台目录自动刷新">
        <SettingsCard>
          <SettingsSwitch
            label="启用自动目录刷新"
            hint="托管生效期间在插件后台定期检查 Magpie 模型目录变化，有变动时自动刷新内置 Antigravity；无需额外配置 systemd 或计划任务。"
            value={autoRefresh}
            onValueChange={setAutoRefresh}
            disabled={busy}
          />
          <SettingsInput
            label="刷新检查间隔（秒）"
            placeholder="60"
            hint="最小 15 秒，默认 60 秒。仅在模型目录快照变化或上次失败时触发 Paseo 刷新。"
            initialValue={draft.refreshIntervalSeconds}
            onChangeText={(text: string) => updateField("refreshIntervalSeconds", text)}
            disabled={busy}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="连接与适配器配置">
        <SettingsCard>
          {ADAPTER_FIELDS.map((field) => (
            <SettingsInput
              key={field.key}
              label={field.label}
              placeholder={field.placeholder}
              hint={field.hint}
              initialValue={draft[field.key]}
              onChangeText={(text: string) => updateField(field.key, text)}
              disabled={busy}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="配置操作">
        <SettingsCard>
          <SettingsAction
            label="仅保存设置"
            hint="保存表单改动。若当前已处于托管状态，后台会自动重写 adapter.json 并按需同步 command。"
            actionLabel={settingsState.saving ? "保存中…" : "保存"}
            onPress={() => {
              void onSaveOnly();
            }}
            disabled={busy}
            error={formError ?? settingsState.saveError}
          />
          <SettingsAction
            label="重新读取"
            hint="放弃当前草稿改动，重新读取已保存的设置与托管状态。"
            actionLabel="重新读取"
            onPress={() => {
              void settingsState.reload();
              onReloadStatus();
            }}
            disabled={busy}
          />
          <SettingsAction
            label="恢复默认设置"
            hint="将表单设置重置为默认值（不会主动修改内置 antigravity.command）。"
            actionLabel="重置"
            onPress={() => {
              void settingsState.reset();
            }}
            disabled={busy}
          />
        </SettingsCard>
      </SettingsSection>

      {status?.catalog && status.catalog.models.length > 0 && (
        <ModelPreview
          models={status.catalog.models}
          defaultModel={status.catalog.defaultModel}
        />
      )}
    </View>
  );
}

function ModelPreview({
  models,
  defaultModel,
}: {
  models: readonly string[];
  defaultModel: string | null;
}) {
  const [filter, setFilter] = useState("");
  const [limit, setLimit] = useState(30);
  const query = filter.trim().toLowerCase();
  const matches = query
    ? models.filter((model) => model.toLowerCase().includes(query))
    : models;

  return (
    <SettingsSection title={`Magpie 可用模型 · ${models.length}`}>
      <SettingsCard>
        <SettingsInput
          label="搜索模型"
          placeholder="输入模型 ID 关键字"
          onChangeText={(text: string) => {
            setFilter(text);
            setLimit(30);
          }}
        />
        {matches.slice(0, limit).map((modelId) => (
          <SettingsRow
            key={modelId}
            label={modelId}
            hint={modelId === defaultModel ? "默认模型" : undefined}
          />
        ))}
        {matches.length === 0 && <SettingsRow label="没有匹配的模型" />}
        {matches.length > limit && (
          <SettingsAction
            label={`已显示 ${limit} / ${matches.length}`}
            actionLabel="显示更多"
            onPress={() => setLimit((value) => value + 30)}
          />
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
