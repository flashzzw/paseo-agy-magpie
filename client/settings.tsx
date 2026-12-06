import { useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
  useSubscription,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSwitch,
  useToast,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import {
  applyRpc,
  preflightRpc,
  refreshRpc,
  restoreRpc,
  statusRpc,
  statusSubscription,
  type ManagementMode,
  type ManagerStatus,
  type PreflightResult,
  type RestoreTarget,
} from "../shared/rpc";
import {
  agyMagpieSettings,
  DEFAULT_APP_DATA_DIR,
  DEFAULT_HEARTBEAT_SECONDS,
  DEFAULT_UPSTREAM_TIMEOUT_SECONDS,
  settingsSchema,
  type AgyMagpieSettings,
} from "../shared/settings";
import {
  parseBoundedNumber,
  validateAppDataDir,
  validateGatewayUrl,
  type ValidationErrorCode,
} from "../shared/validation";
import {
  ActionButton,
  CollapsibleToggleHeader,
  CommandSnippetRow,
  ConfirmActionRow,
  InlineNotice,
  PreflightPanel,
  RowDivider,
  StatusPill,
  toneColor,
  type SemanticTone,
} from "./components";
import { messages } from "./messages";
import { ModelCatalogSection } from "./model-catalog";

type TextFieldKey = Exclude<keyof AgyMagpieSettings, "autoRefreshEnabled">;
type TextDraft = Record<TextFieldKey, string>;
type FieldErrors = Partial<Record<TextFieldKey, string>>;

const EMPTY_INPUT = {} as const;
const REFRESH_PRESETS = [30, 60, 180, 300] as const;
const ADVANCED_KEYS: readonly TextFieldKey[] = [
  "agyBinary",
  "pythonBinary",
  "profileDir",
  "appDataDir",
  "upstreamTimeoutSeconds",
  "heartbeatSeconds",
];

function errorText(error: unknown): string | undefined {
  return error instanceof Error ? error.message : error ? String(error) : undefined;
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

function countDirtyFields(
  draft: TextDraft,
  autoRefresh: boolean,
  saved: AgyMagpieSettings,
): number {
  let dirty = 0;
  if (draft.gatewayUrl.trim() !== saved.gatewayUrl) dirty += 1;
  if (draft.keyFile.trim() !== saved.keyFile) dirty += 1;
  if (draft.settingsFile.trim() !== saved.settingsFile) dirty += 1;
  if (draft.agyBinary.trim() !== saved.agyBinary) dirty += 1;
  if (draft.pythonBinary.trim() !== saved.pythonBinary) dirty += 1;
  if (draft.profileDir.trim() !== saved.profileDir) dirty += 1;
  if (draft.appDataDir.trim() !== saved.appDataDir) dirty += 1;
  if (draft.upstreamTimeoutSeconds.trim() !== String(saved.upstreamTimeoutSeconds)) dirty += 1;
  if (draft.heartbeatSeconds.trim() !== String(saved.heartbeatSeconds)) dirty += 1;
  if (autoRefresh !== saved.autoRefreshEnabled) dirty += 1;
  if (draft.refreshIntervalSeconds.trim() !== String(saved.refreshIntervalSeconds)) dirty += 1;
  return dirty;
}

function countCustomizedAdvanced(draft: TextDraft): number {
  let count = 0;
  if (draft.agyBinary.trim().length > 0) count += 1;
  if (draft.pythonBinary.trim().length > 0) count += 1;
  if (draft.profileDir.trim().length > 0) count += 1;
  if (draft.appDataDir.trim() && draft.appDataDir.trim() !== DEFAULT_APP_DATA_DIR) count += 1;
  if (draft.upstreamTimeoutSeconds.trim() !== String(DEFAULT_UPSTREAM_TIMEOUT_SECONDS)) count += 1;
  if (draft.heartbeatSeconds.trim() !== String(DEFAULT_HEARTBEAT_SECONDS)) count += 1;
  return count;
}

function modeVisual(mode: ManagementMode): { tone: SemanticTone; icon: string } {
  switch (mode) {
    case "active":
      return { tone: "success", icon: "CheckCircle2" };
    case "outdated":
      return { tone: "warning", icon: "RefreshCw" };
    case "stale_unmanaged":
      return { tone: "warning", icon: "AlertTriangle" };
    case "external_override":
      return { tone: "danger", icon: "ShieldAlert" };
    default:
      return { tone: "neutral", icon: "Circle" };
  }
}

function formatCommand(command: readonly string[] | null, fallback: string): string {
  return command && command.length > 0 ? command.join(" ") : fallback;
}

function formatTimestamp(iso: string | null, neverText: string): string {
  if (!iso) return neverText;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

export function AgyMagpieSettingsScreen(props: PluginSurfaceProps) {
  return <SettingsContent key={props.host.id} {...props} />;
}

function SettingsContent({ host, theme, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const settings = useAgySettings();
  const statusCall = useRpc(statusRpc);
  const applyCall = useRpc(applyRpc);
  const restoreCall = useRpc(restoreRpc);
  const refreshCall = useRpc(refreshRpc);
  const preflightCall = useRpc(preflightRpc);
  const cache = useQueryClient();

  const queryKey = useMemo(() => ["agy-magpie", host.id, "status"] as const, [host.id]);

  const statusQuery = useQuery({
    queryKey,
    queryFn: () => statusCall(EMPTY_INPUT),
    retry: false,
    refetchOnWindowFocus: false,
  });

  // Live updates when background catalog refresh or settings sync changes host status.
  useSubscription(statusSubscription, EMPTY_INPUT, (nextStatus) => {
    cache.setQueryData(queryKey, nextStatus);
  });

  const setStatus = (next: ManagerStatus) => cache.setQueryData(queryKey, next);

  const applyMutation = useMutation({
    mutationFn: (input: { force?: boolean; acknowledgeCorruptState?: boolean }) => applyCall(input),
    onSuccess: (next) => {
      setStatus(next);
      if (next.lastError) {
        toast.show(t("toasts.appliedWithError", { error: next.lastError }), { variant: "warning" });
      } else if (next.catalog) {
        toast.show(t("toasts.applied", { count: next.catalog.modelCount }), { variant: "success" });
      } else {
        toast.show(t("toasts.appliedNoCatalog"), { variant: "success" });
      }
    },
    onError: (error) => {
      toast.error(errorText(error) ?? t("notices.lastErrorTitle"));
    },
  });

  const restoreMutation = useMutation({
    mutationFn: (target: RestoreTarget) => restoreCall({ target }),
    onSuccess: (next, target) => {
      setStatus(next);
      if (next.lastError) {
        toast.show(t("toasts.restoredWithError", { error: next.lastError }), { variant: "warning" });
      } else {
        toast.show(target === "abandon" ? t("toasts.abandoned") : t("toasts.restored"), {
          variant: "success",
        });
      }
    },
    onError: (error) => {
      toast.error(errorText(error) ?? t("notices.lastErrorTitle"));
    },
  });

  const refreshMutation = useMutation({
    mutationFn: () => refreshCall(EMPTY_INPUT),
    onSuccess: (next) => {
      setStatus(next);
      if (next.lastError) {
        toast.error(next.lastError);
      } else if (next.catalog) {
        toast.show(t("toasts.refreshed", { count: next.catalog.modelCount }), {
          variant: "success",
        });
      }
    },
    onError: (error) => {
      toast.error(errorText(error) ?? t("notices.lastErrorTitle"));
    },
  });

  const preflightMutation = useMutation({
    mutationFn: (input: { settings?: AgyMagpieSettings }) => preflightCall(input),
    onSuccess: (result) => {
      if (result.ok && result.catalog) {
        toast.show(t("toasts.preflightPass", { count: result.catalog.modelCount }), {
          variant: "success",
        });
      } else if (!result.ok) {
        toast.show(t("toasts.preflightFail"), { variant: "warning" });
      }
    },
    onError: (error) => {
      toast.error(errorText(error) ?? t("notices.lastErrorTitle"));
    },
  });

  const muted = { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 20 };
  const padding = layout.compact ? 16 : 24;

  if (settings.status === "loading") {
    return (
      <View style={{ padding, backgroundColor: theme.colors.surface0 }}>
        <Text style={muted}>{t("loadingSettings")}</Text>
      </View>
    );
  }

  if (settings.status === "error") {
    return (
      <View style={{ gap: 12, padding, backgroundColor: theme.colors.surface0 }}>
        <InlineNotice
          theme={theme}
          tone="danger"
          icon="AlertCircle"
          title={t("loadSettingsFailed", { error: settings.error })}
          actions={
            <ActionButton
              theme={theme}
              label={t("retry")}
              icon="RefreshCw"
              variant="secondary"
              size="compact"
              onPress={() => {
                void settings.reload();
              }}
            />
          }
        />
      </View>
    );
  }

  if (settings.status === "invalid") {
    return (
      <View style={{ gap: 12, padding, backgroundColor: theme.colors.surface0 }}>
        <InlineNotice
          theme={theme}
          tone="danger"
          icon="AlertTriangle"
          title={t("invalidSettings", { error: settings.error })}
        />
        <SettingsCard>
          <SettingsAction
            label={t("resetDefaults")}
            hint={t("resetDefaultsHint")}
            actionLabel={t("resetAction")}
            onPress={() => {
              void settings.reset();
            }}
          />
          <SettingsAction
            label={t("reloadLabel")}
            actionLabel={t("retry")}
            onPress={() => {
              void settings.reload();
            }}
          />
        </SettingsCard>
      </View>
    );
  }

  const busy =
    settings.saving ||
    applyMutation.isPending ||
    restoreMutation.isPending ||
    refreshMutation.isPending ||
    preflightMutation.isPending;

  const actionError =
    errorText(applyMutation.error) ??
    errorText(restoreMutation.error) ??
    errorText(refreshMutation.error) ??
    errorText(preflightMutation.error);

  const clearActionErrors = () => {
    applyMutation.reset();
    restoreMutation.reset();
    refreshMutation.reset();
    preflightMutation.reset();
  };

  return (
    <ReadySettingsView
      key={settings.revision}
      theme={theme}
      layout={layout}
      settingsState={settings}
      status={statusQuery.data}
      statusLoading={statusQuery.isLoading || statusQuery.isFetching}
      statusError={errorText(statusQuery.error)}
      busy={busy}
      applying={applyMutation.isPending}
      restoring={restoreMutation.isPending}
      refreshing={refreshMutation.isPending}
      testing={preflightMutation.isPending}
      preflightResult={preflightMutation.data}
      preflightError={errorText(preflightMutation.error)}
      actionError={actionError}
      onDismissPreflight={() => preflightMutation.reset()}
      onReloadStatus={() => {
        clearActionErrors();
        void statusQuery.refetch();
      }}
      onApply={async (options) => {
        clearActionErrors();
        await applyMutation.mutateAsync(options);
      }}
      onRestore={(target) => {
        clearActionErrors();
        restoreMutation.mutate(target);
      }}
      onRefresh={() => {
        clearActionErrors();
        refreshMutation.mutate();
      }}
      onPreflight={async (draftValues) => {
        clearActionErrors();
        await preflightMutation.mutateAsync({ settings: draftValues });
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
  testing,
  preflightResult,
  actionError,
  onDismissPreflight,
  onReloadStatus,
  onApply,
  onRestore,
  onRefresh,
  onPreflight,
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
  testing: boolean;
  preflightResult: PreflightResult | undefined;
  preflightError: string | undefined;
  actionError: string | undefined;
  onDismissPreflight(): void;
  onReloadStatus(): void;
  onApply(options: { force?: boolean; acknowledgeCorruptState?: boolean }): Promise<void>;
  onRestore(target: RestoreTarget): void;
  onRefresh(): void;
  onPreflight(draftValues?: AgyMagpieSettings): Promise<void>;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const values = settingsState.values;

  const [draft, setDraft] = useState<TextDraft>(() => toTextDraft(values));
  const [autoRefresh, setAutoRefresh] = useState(values.autoRefreshEnabled);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  // Incrementing draftEpoch reliably remounts uncontrolled SettingsInput instances on discard/reload.
  const [draftEpoch, setDraftEpoch] = useState(0);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [pendingApplyConfirm, setPendingApplyConfirm] = useState<
    "external" | "corrupt" | "abandon" | null
  >(null);
  const [preflightUsedDraft, setPreflightUsedDraft] = useState(false);

  const intervalInputRef = useRef<SettingsInputHandle>(null);

  const padding = layout.compact ? 16 : 24;
  const dirtyCount = useMemo(
    () => countDirtyFields(draft, autoRefresh, values),
    [draft, autoRefresh, values],
  );
  const customizedAdvancedCount = useMemo(() => countCustomizedAdvanced(draft), [draft]);
  const hasAdvancedError = ADVANCED_KEYS.some((key) => Boolean(fieldErrors[key]));

  const updateField = (key: TextFieldKey, text: string) => {
    setDraft((current) => ({ ...current, [key]: text }));
    setFieldErrors((current) => {
      if (!current[key]) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const resetLocalDraft = () => {
    setDraft(toTextDraft(values));
    setAutoRefresh(values.autoRefreshEnabled);
    setFieldErrors({});
    setPendingApplyConfirm(null);
    setDraftEpoch((n) => n + 1);
  };

  const validationMessage = (code: ValidationErrorCode): string => {
    switch (code) {
      case "gateway_empty":
        return t("validation.gatewayRequired");
      case "gateway_scheme":
        return t("validation.gatewayScheme");
      case "gateway_credentials":
        return t("validation.gatewayCredentials");
      case "gateway_query_or_fragment":
        return t("validation.gatewayQueryOrFragment");
      case "gateway_host_or_port":
        return t("validation.gatewayHostOrPort");
      case "app_data_dir_invalid":
        return t("validation.appDataDirInvalid");
      case "timeout_invalid":
        return t("validation.timeoutInvalid");
      case "heartbeat_invalid":
        return t("validation.heartbeatInvalid");
      case "refresh_interval_invalid":
        return t("validation.refreshIntervalInvalid");
    }
  };

  const validateDraft = (options: {
    requireGateway: boolean;
  }): { ok: true; parsed: AgyMagpieSettings } | { ok: false } => {
    const errors: FieldErrors = {};

    let normalizedGateway = "";
    if (draft.gatewayUrl.trim().length > 0 || options.requireGateway) {
      const checked = validateGatewayUrl(draft.gatewayUrl);
      if (!checked.ok) {
        errors.gatewayUrl = validationMessage(checked.code);
      } else {
        normalizedGateway = checked.value;
      }
    }

    const appDataCheck = validateAppDataDir(draft.appDataDir);
    if (!appDataCheck.ok) {
      errors.appDataDir = validationMessage(appDataCheck.code);
    }

    const timeoutCheck = parseBoundedNumber(draft.upstreamTimeoutSeconds, {
      min: 1,
      max: 86_400,
      integer: true,
      code: "timeout_invalid",
      message: t("validation.timeoutInvalid"),
    });
    if (!timeoutCheck.ok) {
      errors.upstreamTimeoutSeconds = timeoutCheck.message;
    }

    const heartbeatCheck = parseBoundedNumber(draft.heartbeatSeconds, {
      min: 0.1,
      max: 300,
      code: "heartbeat_invalid",
      message: t("validation.heartbeatInvalid"),
    });
    if (!heartbeatCheck.ok) {
      errors.heartbeatSeconds = heartbeatCheck.message;
    }

    const intervalCheck = autoRefresh
      ? parseBoundedNumber(draft.refreshIntervalSeconds, {
          min: 15,
          max: 86_400,
          integer: true,
          code: "refresh_interval_invalid",
          message: t("validation.refreshIntervalInvalid"),
        })
      : ({ ok: true, value: values.refreshIntervalSeconds } as const);
    if (!intervalCheck.ok) {
      errors.refreshIntervalSeconds = intervalCheck.message;
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      if (ADVANCED_KEYS.some((key) => Boolean(errors[key]))) {
        setAdvancedOpen(true);
      }
      toast.show(t("validation.formInvalid"), { variant: "warning" });
      return { ok: false };
    }

    const candidate = settingsSchema.safeParse({
      gatewayUrl: normalizedGateway,
      keyFile: draft.keyFile.trim(),
      settingsFile: draft.settingsFile.trim(),
      agyBinary: draft.agyBinary.trim(),
      pythonBinary: draft.pythonBinary.trim(),
      profileDir: draft.profileDir.trim(),
      appDataDir: appDataCheck.ok ? appDataCheck.value : DEFAULT_APP_DATA_DIR,
      upstreamTimeoutSeconds: timeoutCheck.ok ? timeoutCheck.value : DEFAULT_UPSTREAM_TIMEOUT_SECONDS,
      heartbeatSeconds: heartbeatCheck.ok ? heartbeatCheck.value : DEFAULT_HEARTBEAT_SECONDS,
      autoRefreshEnabled: autoRefresh,
      refreshIntervalSeconds: intervalCheck.ok ? intervalCheck.value : 60,
    });

    if (!candidate.success) {
      toast.error(candidate.error.issues[0]?.message ?? t("validation.formInvalid"));
      return { ok: false };
    }

    setFieldErrors({});
    return { ok: true, parsed: candidate.data };
  };

  const persistDraft = async (parsed: AgyMagpieSettings, skipIfClean: boolean): Promise<boolean> => {
    if (skipIfClean && dirtyCount === 0) return true;
    const saved = await settingsState.save(parsed, settingsState.revision);
    if (saved) {
      setDraft(toTextDraft(parsed));
      setAutoRefresh(parsed.autoRefreshEnabled);
      setDraftEpoch((n) => n + 1);
    }
    return saved;
  };

  const handleSaveOnly = async () => {
    const result = validateDraft({ requireGateway: false });
    if (!result.ok) return;
    const saved = await persistDraft(result.parsed, false);
    if (saved) {
      toast.show(t("toasts.saved"), { variant: "success" });
      onReloadStatus();
    }
  };

  const executeSaveAndApply = async (options: {
    force?: boolean;
    acknowledgeCorruptState?: boolean;
  }) => {
    const result = validateDraft({ requireGateway: true });
    if (!result.ok) return;
    const saved = await persistDraft(result.parsed, true);
    if (!saved) return;
    setPendingApplyConfirm(null);
    try {
      await onApply(options);
      onDismissPreflight();
    } catch {
      // Mutation state and toast already surface the error.
    }
  };

  const handlePrimaryApplyRequest = () => {
    const mode = status?.mode ?? "unmanaged";
    if (status?.stateCorrupt) {
      setPendingApplyConfirm("corrupt");
      return;
    }
    if (mode === "external_override") {
      setPendingApplyConfirm("external");
      return;
    }
    void executeSaveAndApply({});
  };

  const handlePreflight = async () => {
    const result = validateDraft({ requireGateway: true });
    if (!result.ok) return;
    setPreflightUsedDraft(dirtyCount > 0);
    try {
      await onPreflight(result.parsed);
    } catch {
      // Handled via mutation toast.
    }
  };

  const mode: ManagementMode = status?.mode ?? "unmanaged";
  const visual = modeVisual(mode);
  const hasCustomBackup = Boolean(status?.backup?.previousCommand);
  const defaultPaths = status?.defaultPaths;

  const watcherBadge = status?.watcherActive
    ? {
        label: t("statusBar.watcherOn", { seconds: status.refreshIntervalSeconds }),
        tone: "success" as SemanticTone,
        icon: "Activity",
      }
    : status?.managed && status.autoRefreshEnabled
      ? {
          label: t("statusBar.watcherPaused"),
          tone: "warning" as SemanticTone,
          icon: "PauseCircle",
        }
      : {
          label: t("statusBar.watcherOff"),
          tone: "neutral" as SemanticTone,
          icon: "Clock",
        };

  // Context-aware primary CTA label
  const primaryButton = (() => {
    if (applying) {
      return {
        label: t("actions.applying"),
        icon: "RefreshCw",
        onPress: () => {},
        variant: "primary" as const,
      };
    }
    if (mode === "external_override") {
      return {
        label: t("actions.reclaim"),
        icon: "ShieldAlert",
        onPress: handlePrimaryApplyRequest,
        variant: "danger" as const,
      };
    }
    if (mode === "active" && dirtyCount === 0) {
      return {
        label: refreshing ? t("actions.refreshing") : t("actions.refreshCatalog"),
        icon: "RefreshCw",
        onPress: onRefresh,
        variant: "primary" as const,
      };
    }
    if (mode === "active") {
      return {
        label: t("actions.saveAndReapply"),
        icon: "Check",
        onPress: handlePrimaryApplyRequest,
        variant: "primary" as const,
      };
    }
    if (mode === "outdated" || mode === "stale_unmanaged") {
      return {
        label: t("actions.syncCommand"),
        icon: "RefreshCw",
        onPress: handlePrimaryApplyRequest,
        variant: "primary" as const,
      };
    }
    return {
      label: dirtyCount > 0 ? t("actions.saveAndTakeOver") : t("actions.takeOver"),
      icon: "PlugZap",
      onPress: handlePrimaryApplyRequest,
      variant: "primary" as const,
    };
  })();

  const pathHint = (baseHint: string, resolvedPath?: string): string =>
    resolvedPath
      ? `${baseHint}\n${t("fields.resolvedDefault", { path: resolvedPath })}`
      : baseHint;

  const currentIntervalNumber = Number(draft.refreshIntervalSeconds.trim());

  return (
    <View style={{ gap: layout.compact ? 20 : 24, padding, backgroundColor: theme.colors.surface0 }}>
      {/* 1. Operational Status Summary */}
      <SettingsSection
        title={t("sections.status")}
        trailing={
          <StatusPill
            theme={theme}
            label={watcherBadge.label}
            tone={watcherBadge.tone}
            icon={watcherBadge.icon}
          />
        }
      >
        <View
          style={{
            borderRadius: 12,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            overflow: "hidden",
          }}
        >
          {/* Header status row */}
          <View style={{ padding: 14, gap: 12 }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "flex-start",
                justifyContent: "space-between",
                gap: 10,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10, flex: 1 }}>
                <View style={{ paddingTop: 2 }}>
                  <Icon
                    name={statusLoading && !status ? "Loader" : visual.icon}
                    size={18}
                    color={toneColor(theme, visual.tone)}
                  />
                </View>
                <View style={{ flex: 1, gap: 3 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                    <Text
                      style={{
                        color: theme.colors.foreground,
                        fontSize: 15,
                        fontWeight: "600",
                      }}
                    >
                      {statusLoading && !status
                        ? t("statusBar.loading")
                        : status
                          ? t(`modes.${mode}.title`)
                          : t("statusBar.unavailable")}
                    </Text>
                    {status ? (
                      <StatusPill
                        theme={theme}
                        label={t(`modes.${mode}.badge`)}
                        tone={visual.tone}
                      />
                    ) : null}
                  </View>
                  {status ? (
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: 13,
                        lineHeight: 19,
                      }}
                    >
                      {t(`modes.${mode}.summary`)}
                    </Text>
                  ) : null}
                </View>
              </View>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("statusBar.refreshStatus")}
                disabled={busy}
                onPress={onReloadStatus}
                style={({ pressed }) => ({
                  padding: 6,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  opacity: busy ? 0.45 : pressed ? 0.7 : 1,
                })}
              >
                <Icon name="RefreshCw" size={14} color={theme.colors.foregroundMuted} />
              </Pressable>
            </View>

            {/* Operational facts strip */}
            {status ? (
              <View
                style={{
                  flexDirection: layout.compact ? "column" : "row",
                  flexWrap: "wrap",
                  gap: layout.compact ? 8 : 16,
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                }}
              >
                <View style={{ minWidth: 110, gap: 2 }}>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {t("statusBar.modelsMetric")}
                  </Text>
                  <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                    {status.catalog
                      ? t("statusBar.modelsCount", { count: status.catalog.modelCount })
                      : t("statusBar.modelsNone")}
                  </Text>
                </View>

                <View style={{ minWidth: 140, flex: layout.compact ? undefined : 1, gap: 2 }}>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {t("statusBar.defaultModelMetric")}
                  </Text>
                  <Text
                    style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}
                    numberOfLines={1}
                  >
                    {status.catalog?.defaultModel ?? t("statusBar.defaultNone")}
                  </Text>
                </View>

                <View style={{ minWidth: 135, gap: 2 }}>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {t("statusBar.lastRefreshMetric")}
                  </Text>
                  <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                    {formatTimestamp(status.lastRefreshedAt, t("statusBar.neverRefreshed"))}
                  </Text>
                </View>

                {status.agyVersion ? (
                  <View style={{ minWidth: 80, gap: 2 }}>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      {t("statusBar.agyVersionMetric")}
                    </Text>
                    <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                      {status.agyVersion}
                    </Text>
                  </View>
                ) : null}
              </View>
            ) : null}

            {/* Primary action bar */}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <ActionButton
                theme={theme}
                label={primaryButton.label}
                icon={primaryButton.icon}
                variant={primaryButton.variant}
                disabled={busy}
                onPress={primaryButton.onPress}
              />
              <ActionButton
                theme={theme}
                label={testing ? t("actions.testing") : t("actions.testConnection")}
                icon="PlugZap"
                variant="secondary"
                disabled={busy}
                onPress={() => {
                  void handlePreflight();
                }}
              />
              {mode === "active" && dirtyCount > 0 ? (
                <ActionButton
                  theme={theme}
                  label={refreshing ? t("actions.refreshing") : t("actions.refreshCatalog")}
                  icon="RefreshCw"
                  variant="ghost"
                  disabled={busy}
                  onPress={onRefresh}
                />
              ) : null}
              {mode === "external_override" ? (
                <ActionButton
                  theme={theme}
                  label={t("recovery.abandonAction")}
                  variant="secondary"
                  disabled={busy}
                  onPress={() => setPendingApplyConfirm("abandon")}
                />
              ) : null}
            </View>

            {/* Inline confirmation for reclaiming external override, corrupt state, or abandoning management */}
            {pendingApplyConfirm === "abandon" ? (
              <InlineNotice
                theme={theme}
                tone="warning"
                icon="AlertTriangle"
                title={t("actions.abandonConfirmTitle")}
                detail={t("actions.abandonConfirmDetail")}
                actions={
                  <>
                    <ActionButton
                      theme={theme}
                      label={t("actions.abandonConfirmAction")}
                      variant="primary"
                      size="compact"
                      disabled={busy}
                      onPress={() => {
                        setPendingApplyConfirm(null);
                        onRestore("abandon");
                      }}
                    />
                    <ActionButton
                      theme={theme}
                      label={t("actions.cancel")}
                      variant="ghost"
                      size="compact"
                      onPress={() => setPendingApplyConfirm(null)}
                    />
                  </>
                }
              />
            ) : null}

            {pendingApplyConfirm === "external" ? (
              <InlineNotice
                theme={theme}
                tone="danger"
                icon="ShieldAlert"
                title={t("actions.reclaimConfirmTitle")}
                detail={t("actions.reclaimConfirmDetail")}
                actions={
                  <>
                    <ActionButton
                      theme={theme}
                      label={t("actions.reclaimConfirmAction")}
                      variant="danger"
                      size="compact"
                      disabled={busy}
                      onPress={() => {
                        void executeSaveAndApply({
                          force: true,
                          acknowledgeCorruptState: status?.stateCorrupt,
                        });
                      }}
                    />
                    <ActionButton
                      theme={theme}
                      label={t("actions.cancel")}
                      variant="ghost"
                      size="compact"
                      onPress={() => setPendingApplyConfirm(null)}
                    />
                  </>
                }
              />
            ) : null}

            {pendingApplyConfirm === "corrupt" ? (
              <InlineNotice
                theme={theme}
                tone="warning"
                icon="AlertTriangle"
                title={t("actions.corruptConfirmTitle")}
                detail={t("actions.corruptConfirmDetail")}
                actions={
                  <>
                    <ActionButton
                      theme={theme}
                      label={t("actions.corruptConfirmAction")}
                      variant="danger"
                      size="compact"
                      disabled={busy}
                      onPress={() => {
                        void executeSaveAndApply({
                          force: mode === "external_override",
                          acknowledgeCorruptState: true,
                        });
                      }}
                    />
                    <ActionButton
                      theme={theme}
                      label={t("actions.cancel")}
                      variant="ghost"
                      size="compact"
                      onPress={() => setPendingApplyConfirm(null)}
                    />
                  </>
                }
              />
            ) : null}

            {/* Contextual alert notices */}
            {status?.stateCorrupt ? (
              <InlineNotice
                theme={theme}
                tone="warning"
                icon="AlertTriangle"
                title={t("notices.stateCorruptTitle")}
                detail={t("notices.stateCorruptDetail")}
              />
            ) : null}

            {mode === "external_override" && pendingApplyConfirm !== "external" ? (
              <InlineNotice
                theme={theme}
                tone="warning"
                icon="ShieldAlert"
                title={t("notices.externalOverrideTitle")}
                detail={t("notices.externalOverrideDetail")}
              />
            ) : null}

            {statusError || actionError || status?.lastError || settingsState.saveError ? (
              <InlineNotice
                theme={theme}
                tone="danger"
                icon="AlertCircle"
                title={t("notices.lastErrorTitle")}
                detail={
                  statusError ?? actionError ?? settingsState.saveError ?? status?.lastError
                }
                actions={
                  statusError ? (
                    <ActionButton
                      theme={theme}
                      label={t("retry")}
                      icon="RefreshCw"
                      size="compact"
                      onPress={onReloadStatus}
                    />
                  ) : undefined
                }
              />
            ) : null}

            {status?.settingsError ? (
              <InlineNotice
                theme={theme}
                tone="warning"
                icon="SlidersHorizontal"
                title={t("notices.settingsErrorTitle")}
                detail={status.settingsError}
              />
            ) : null}
          </View>

          {/* Collapsible command & diagnostics drawer */}
          {status ? (
            <>
              <RowDivider theme={theme} />
              <CollapsibleToggleHeader
                theme={theme}
                title={
                  diagnosticsOpen
                    ? t("statusBar.hideDiagnostics")
                    : t("statusBar.showDiagnostics")
                }
                summary={status.resolvedPaths.platform}
                expanded={diagnosticsOpen}
                onToggle={() => setDiagnosticsOpen((open) => !open)}
              />
              {diagnosticsOpen ? (
                <View style={{ paddingHorizontal: 14, paddingBottom: 14, gap: 10 }}>
                  <CommandSnippetRow
                    theme={theme}
                    label={t("statusBar.currentCommand")}
                    value={formatCommand(
                      status.currentCommand,
                      t("statusBar.defaultCommandFallback"),
                    )}
                    copyLabel={t("statusBar.copy")}
                    copiedMessage={t("statusBar.copied")}
                    copyFailedMessage={t("statusBar.copyFailed")}
                  />
                  {status.desiredCommand ? (
                    <CommandSnippetRow
                      theme={theme}
                      label={t("statusBar.desiredCommand")}
                      value={status.desiredCommand.join(" ")}
                      copyLabel={t("statusBar.copy")}
                      copiedMessage={t("statusBar.copied")}
                      copyFailedMessage={t("statusBar.copyFailed")}
                    />
                  ) : null}
                  {status.backup ? (
                    <CommandSnippetRow
                      theme={theme}
                      label={t("statusBar.backupCommand")}
                      value={
                        status.backup.previousCommand
                          ? status.backup.previousCommand.join(" ")
                          : t("statusBar.noBackupRecorded")
                      }
                      copyLabel={t("statusBar.copy")}
                      copiedMessage={t("statusBar.copied")}
                      copyFailedMessage={t("statusBar.copyFailed")}
                    />
                  ) : null}
                  <CommandSnippetRow
                    theme={theme}
                    label={t("statusBar.adapterConfig")}
                    value={status.adapterConfigPath}
                    copyLabel={t("statusBar.copy")}
                    copiedMessage={t("statusBar.copied")}
                    copyFailedMessage={t("statusBar.copyFailed")}
                  />
                </View>
              ) : null}
            </>
          ) : null}
        </View>
      </SettingsSection>

      {/* 2. Inline Preflight Diagnostics (shown after Test Connection) */}
      {preflightResult ? (
        <PreflightPanel
          theme={theme}
          result={preflightResult}
          title={t("preflight.title")}
          summaryText={
            preflightResult.ok ? t("preflight.passed") : t("preflight.failed")
          }
          sourceNote={
            preflightUsedDraft ? t("preflight.draftNote") : t("preflight.savedNote")
          }
          stepLabels={{
            config: t("preflight.stepConfig"),
            files: t("preflight.stepFiles"),
            runtime: t("preflight.stepRuntime"),
            catalog: t("preflight.stepCatalog"),
          }}
          recheckLabel={t("preflight.recheck")}
          dismissLabel={t("preflight.dismiss")}
          applyLabel={
            dirtyCount > 0 || mode !== "active" ? t("preflight.applyNow") : undefined
          }
          busy={busy}
          onRecheck={() => {
            void handlePreflight();
          }}
          onDismiss={onDismissPreflight}
          onApplyNow={handlePrimaryApplyRequest}
        />
      ) : null}

      {/* 3. Unsaved Changes Action Strip */}
      {dirtyCount > 0 ? (
        <InlineNotice
          theme={theme}
          tone="accent"
          icon="Edit3"
          title={t("notices.unsavedTitle", { count: dirtyCount })}
          detail={t("notices.unsavedHint")}
          actions={
            <>
              <ActionButton
                theme={theme}
                label={applying ? t("actions.applying") : t("notices.saveAndApply")}
                icon="Check"
                variant="primary"
                size="compact"
                disabled={busy}
                onPress={handlePrimaryApplyRequest}
              />
              <ActionButton
                theme={theme}
                label={settingsState.saving ? t("actions.saving") : t("notices.saveOnly")}
                variant="secondary"
                size="compact"
                disabled={busy}
                onPress={() => {
                  void handleSaveOnly();
                }}
              />
              <ActionButton
                theme={theme}
                label={t("notices.discardChanges")}
                icon="RotateCcw"
                variant="ghost"
                size="compact"
                disabled={busy}
                onPress={resetLocalDraft}
              />
            </>
          }
        />
      ) : null}

      {/* 4. Core Connection Configuration (only the 3 essentials) */}
      <View key={`form-${draftEpoch}`} style={{ gap: layout.compact ? 20 : 24 }}>
        <SettingsSection title={t("sections.connection")}>
          <SettingsCard>
            <SettingsInput
              label={t("fields.gatewayUrlLabel")}
              placeholder={t("fields.gatewayUrlPlaceholder")}
              hint={t("fields.gatewayUrlHint")}
              initialValue={draft.gatewayUrl}
              onChangeText={(text: string) => updateField("gatewayUrl", text)}
              disabled={busy}
              error={fieldErrors.gatewayUrl}
            />
            <SettingsInput
              label={t("fields.keyFileLabel")}
              placeholder={t("fields.keyFilePlaceholder")}
              hint={pathHint(t("fields.keyFileHint"), defaultPaths?.keyFile)}
              initialValue={draft.keyFile}
              onChangeText={(text: string) => updateField("keyFile", text)}
              disabled={busy}
              error={fieldErrors.keyFile}
            />
            <SettingsInput
              label={t("fields.settingsFileLabel")}
              placeholder={t("fields.settingsFilePlaceholder")}
              hint={pathHint(t("fields.settingsFileHint"), defaultPaths?.settingsFile)}
              initialValue={draft.settingsFile}
              onChangeText={(text: string) => updateField("settingsFile", text)}
              disabled={busy}
              error={fieldErrors.settingsFile}
            />
          </SettingsCard>
        </SettingsSection>

        {/* 5. Background Catalog Auto-Refresh */}
        <SettingsSection title={t("sections.autoRefresh")}>
          <SettingsCard>
            <SettingsSwitch
              label={t("fields.autoRefreshLabel")}
              hint={
                status?.managed
                  ? t("fields.autoRefreshHintActive")
                  : t("fields.autoRefreshHintInactive")
              }
              value={autoRefresh}
              onValueChange={setAutoRefresh}
              disabled={busy}
            />
            {autoRefresh ? (
              <>
                <View
                  style={{
                    paddingHorizontal: 14,
                    paddingTop: 10,
                    paddingBottom: 4,
                    flexDirection: "row",
                    flexWrap: "wrap",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {t("fields.presetsLabel")}
                  </Text>
                  {REFRESH_PRESETS.map((seconds) => {
                    const selected = currentIntervalNumber === seconds;
                    return (
                      <Pressable
                        key={seconds}
                        accessibilityRole="button"
                        accessibilityState={{ selected, disabled: busy }}
                        disabled={busy}
                        onPress={() => {
                          const text = String(seconds);
                          updateField("refreshIntervalSeconds", text);
                          intervalInputRef.current?.replaceText(text);
                        }}
                        style={({ pressed }) => ({
                          paddingHorizontal: 10,
                          paddingVertical: 5,
                          borderRadius: 999,
                          borderWidth: 1,
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                          backgroundColor: selected
                            ? theme.colors.accent
                            : theme.colors.surface0,
                          opacity: busy ? 0.45 : pressed ? 0.75 : 1,
                        })}
                      >
                        <Text
                          style={{
                            color: selected
                              ? theme.colors.accentForeground
                              : theme.colors.foreground,
                            fontSize: 12,
                            fontWeight: selected ? "600" : "500",
                          }}
                        >
                          {seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                <SettingsInput
                  ref={intervalInputRef}
                  label={t("fields.refreshIntervalLabel")}
                  placeholder="60"
                  hint={t("fields.refreshIntervalHint")}
                  initialValue={draft.refreshIntervalSeconds}
                  onChangeText={(text: string) => updateField("refreshIntervalSeconds", text)}
                  disabled={busy}
                  error={fieldErrors.refreshIntervalSeconds}
                />
              </>
            ) : null}
          </SettingsCard>
        </SettingsSection>

        {/* 6. Collapsible Advanced Paths & Timeouts */}
        <SettingsSection title={t("sections.advanced")}>
          <SettingsCard>
            <CollapsibleToggleHeader
              theme={theme}
              title={t("sections.advanced")}
              summary={
                hasAdvancedError
                  ? t("fields.advancedHasErrors")
                  : customizedAdvancedCount > 0
                    ? t("fields.advancedToggleSummary", { count: customizedAdvancedCount })
                    : t("fields.advancedToggleDefault")
              }
              summaryTone={
                hasAdvancedError
                  ? "danger"
                  : customizedAdvancedCount > 0
                    ? "accent"
                    : "neutral"
              }
              expanded={advancedOpen || hasAdvancedError}
              onToggle={() => setAdvancedOpen((open) => !open)}
            />
            {advancedOpen || hasAdvancedError ? (
              <>
                <RowDivider theme={theme} />
                <SettingsInput
                  label={t("fields.agyBinaryLabel")}
                  placeholder={t("fields.agyBinaryPlaceholder")}
                  hint={pathHint(t("fields.agyBinaryHint"), defaultPaths?.agyBinary)}
                  initialValue={draft.agyBinary}
                  onChangeText={(text: string) => updateField("agyBinary", text)}
                  disabled={busy}
                  error={fieldErrors.agyBinary}
                />
                <SettingsInput
                  label={t("fields.pythonBinaryLabel")}
                  placeholder={t("fields.pythonBinaryPlaceholder")}
                  hint={pathHint(t("fields.pythonBinaryHint"), defaultPaths?.pythonBinary)}
                  initialValue={draft.pythonBinary}
                  onChangeText={(text: string) => updateField("pythonBinary", text)}
                  disabled={busy}
                  error={fieldErrors.pythonBinary}
                />
                <SettingsInput
                  label={t("fields.profileDirLabel")}
                  placeholder={t("fields.profileDirPlaceholder")}
                  hint={pathHint(t("fields.profileDirHint"), defaultPaths?.profileDir || undefined)}
                  initialValue={draft.profileDir}
                  onChangeText={(text: string) => updateField("profileDir", text)}
                  disabled={busy}
                  error={fieldErrors.profileDir}
                />
                <SettingsInput
                  label={t("fields.appDataDirLabel")}
                  placeholder={t("fields.appDataDirPlaceholder")}
                  hint={t("fields.appDataDirHint")}
                  initialValue={draft.appDataDir}
                  onChangeText={(text: string) => updateField("appDataDir", text)}
                  disabled={busy}
                  error={fieldErrors.appDataDir}
                />
                <SettingsInput
                  label={t("fields.timeoutLabel")}
                  placeholder={t("fields.timeoutPlaceholder")}
                  hint={t("fields.timeoutHint")}
                  initialValue={draft.upstreamTimeoutSeconds}
                  onChangeText={(text: string) => updateField("upstreamTimeoutSeconds", text)}
                  disabled={busy}
                  error={fieldErrors.upstreamTimeoutSeconds}
                />
                <SettingsInput
                  label={t("fields.heartbeatLabel")}
                  placeholder={t("fields.heartbeatPlaceholder")}
                  hint={t("fields.heartbeatHint")}
                  initialValue={draft.heartbeatSeconds}
                  onChangeText={(text: string) => updateField("heartbeatSeconds", text)}
                  disabled={busy}
                  error={fieldErrors.heartbeatSeconds}
                />
              </>
            ) : null}
          </SettingsCard>
        </SettingsSection>
      </View>

      {/* 7. Model Catalog Browser */}
      {status?.catalog && status.catalog.models.length > 0 ? (
        <ModelCatalogSection
          theme={theme}
          compact={layout.compact}
          catalog={status.catalog}
        />
      ) : null}

      {/* 8. Recovery & Reset (inline two-step confirmations for safe rollbacks) */}
      <SettingsSection title={t("sections.recovery")}>
        <SettingsCard>
          {mode === "external_override" || status?.stateCorrupt ? (
            <>
              <ConfirmActionRow
                theme={theme}
                label={t("recovery.abandonLabel")}
                hint={t("recovery.abandonHint")}
                actionLabel={restoring ? t("actions.applying") : t("recovery.abandonAction")}
                confirmLabel={t("recovery.abandonConfirm")}
                cancelLabel={t("actions.cancel")}
                variant="secondary"
                disabled={busy}
                onConfirm={() => onRestore("abandon")}
              />
              <RowDivider theme={theme} />
            </>
          ) : null}

          {status?.canRestore && !status.stateCorrupt ? (
            <>
              <ConfirmActionRow
                theme={theme}
                label={
                  hasCustomBackup
                    ? t("recovery.restoreBackupLabel")
                    : t("recovery.restoreDefaultOnlyLabel")
                }
                hint={
                  status.backup?.previousCommand
                    ? t("recovery.restoreBackupHintWithCmd", {
                        command: status.backup.previousCommand.join(" "),
                      })
                    : t("recovery.restoreBackupHintDefault")
                }
                warning={
                  mode === "external_override" ? t("recovery.restoreExternalWarning") : null
                }
                actionLabel={t("recovery.restoreAction")}
                confirmLabel={t("recovery.restoreConfirm")}
                cancelLabel={t("actions.cancel")}
                variant="danger"
                disabled={busy}
                onConfirm={() => onRestore("backup")}
              />
              <RowDivider theme={theme} />
            </>
          ) : null}

          {(status?.canRestore && hasCustomBackup) || status?.stateCorrupt ? (
            <>
              <ConfirmActionRow
                theme={theme}
                label={t("recovery.restoreDefaultLabel")}
                hint={t("recovery.restoreDefaultHint")}
                warning={
                  mode === "external_override" ? t("recovery.restoreExternalWarning") : null
                }
                actionLabel={t("recovery.restoreDefaultAction")}
                confirmLabel={t("recovery.restoreDefaultConfirm")}
                cancelLabel={t("actions.cancel")}
                variant="danger"
                disabled={busy}
                onConfirm={() => onRestore("default")}
              />
              <RowDivider theme={theme} />
            </>
          ) : null}

          <SettingsAction
            label={t("recovery.reloadActionLabel")}
            hint={t("recovery.reloadActionHint")}
            actionLabel={t("recovery.reloadButton")}
            onPress={() => {
              resetLocalDraft();
              void settingsState.reload();
              onReloadStatus();
              toast.show(t("toasts.reloaded"), { variant: "info", durationMs: 1800 });
            }}
            disabled={busy}
          />
          <RowDivider theme={theme} />
          <ConfirmActionRow
            theme={theme}
            label={t("recovery.resetFormLabel")}
            hint={t("recovery.resetFormHint")}
            actionLabel={t("recovery.resetFormAction")}
            confirmLabel={t("recovery.resetFormConfirm")}
            cancelLabel={t("actions.cancel")}
            variant="danger"
            disabled={busy}
            onConfirm={() => {
              void settingsState.reset().then((ok) => {
                if (ok) {
                  toast.show(t("toasts.formReset"), { variant: "info" });
                }
              });
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
