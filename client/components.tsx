import { useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import type { PreflightResult, PreflightStep } from "../shared/rpc";

export type PluginTheme = PluginSurfaceProps["theme"];
export type SemanticTone = "neutral" | "accent" | "success" | "warning" | "danger";

export const MONO_FONT = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "monospace",
});

/** Produces a soft surface tint when given a #RGB or #RRGGBB theme color; safely falls back otherwise. */
export function withAlpha(color: string, alpha: number, fallback: string): string {
  const hex = color.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(hex)) {
    const r = Number.parseInt(hex.slice(1, 3), 16);
    const g = Number.parseInt(hex.slice(3, 5), 16);
    const b = Number.parseInt(hex.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  if (/^#[0-9a-fA-F]{3}$/.test(hex)) {
    const r = Number.parseInt(hex[1]! + hex[1]!, 16);
    const g = Number.parseInt(hex[2]! + hex[2]!, 16);
    const b = Number.parseInt(hex[3]! + hex[3]!, 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return fallback;
}

export function toneColor(theme: PluginTheme, tone: SemanticTone): string {
  switch (tone) {
    case "accent":
      return theme.colors.accent;
    case "success":
      return theme.colors.statusSuccess;
    case "warning":
      return theme.colors.statusWarning;
    case "danger":
      return theme.colors.statusDanger;
    default:
      return theme.colors.foregroundMuted;
  }
}

export function ActionButton({
  theme,
  label,
  icon,
  variant = "secondary",
  size = "default",
  disabled = false,
  onPress,
  accessibilityLabel,
}: {
  theme: PluginTheme;
  label: string;
  icon?: string;
  variant?: "primary" | "secondary" | "danger" | "ghost";
  size?: "default" | "compact";
  disabled?: boolean;
  onPress(): void;
  accessibilityLabel?: string;
}) {
  const isCompact = size === "compact";
  const background =
    variant === "primary"
      ? theme.colors.accent
      : variant === "danger"
        ? withAlpha(theme.colors.statusDanger, 0.14, theme.colors.surface2)
        : variant === "secondary"
          ? theme.colors.surface2
          : "transparent";

  const borderColor =
    variant === "primary"
      ? theme.colors.accent
      : variant === "danger"
        ? withAlpha(theme.colors.statusDanger, 0.45, theme.colors.statusDanger)
        : variant === "secondary"
          ? theme.colors.border
          : "transparent";

  const textColor =
    variant === "primary"
      ? theme.colors.accentForeground
      : variant === "danger"
        ? theme.colors.statusDanger
        : theme.colors.foreground;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        paddingHorizontal: isCompact ? 10 : 14,
        paddingVertical: isCompact ? 6 : 8,
        borderRadius: 8,
        borderWidth: variant === "ghost" ? 0 : 1,
        borderColor,
        backgroundColor: background,
        opacity: disabled ? 0.45 : pressed ? 0.78 : 1,
      })}
    >
      {icon ? <Icon name={icon} size={isCompact ? 13 : 14} color={textColor} /> : null}
      <Text
        style={{
          color: textColor,
          fontSize: isCompact ? 12 : 13,
          fontWeight: variant === "primary" || variant === "danger" ? "600" : "500",
        }}
        numberOfLines={1}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function StatusPill({
  theme,
  label,
  tone,
  icon,
}: {
  theme: PluginTheme;
  label: string;
  tone: SemanticTone;
  icon?: string;
}) {
  const color = toneColor(theme, tone);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        paddingHorizontal: 9,
        paddingVertical: 4,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: withAlpha(color, 0.35, theme.colors.border),
        backgroundColor: withAlpha(color, 0.12, theme.colors.surface2),
      }}
    >
      {icon ? (
        <Icon name={icon} size={12} color={color} />
      ) : (
        <View
          style={{
            width: 6,
            height: 6,
            borderRadius: 3,
            backgroundColor: color,
          }}
        />
      )}
      <Text
        style={{
          color: tone === "neutral" ? theme.colors.foreground : color,
          fontSize: 12,
          fontWeight: "600",
        }}
        numberOfLines={1}
      >
        {label}
      </Text>
    </View>
  );
}

export function InlineNotice({
  theme,
  tone,
  icon,
  title,
  detail,
  actions,
}: {
  theme: PluginTheme;
  tone: Exclude<SemanticTone, "neutral">;
  icon: string;
  title: string;
  detail?: string | null;
  actions?: ReactNode;
}) {
  const accent = toneColor(theme, tone);
  return (
    <View
      style={{
        paddingHorizontal: 14,
        paddingVertical: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: withAlpha(accent, 0.35, theme.colors.border),
        backgroundColor: withAlpha(accent, 0.08, theme.colors.surface1),
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
        <View style={{ paddingTop: 2 }}>
          <Icon name={icon} size={15} color={accent} />
        </View>
        <View style={{ flex: 1, gap: 3 }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: 13,
              fontWeight: "600",
              lineHeight: 19,
            }}
          >
            {title}
          </Text>
          {detail ? (
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 12,
                lineHeight: 18,
              }}
            >
              {detail}
            </Text>
          ) : null}
        </View>
      </View>
      {actions ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingLeft: 25 }}>
          {actions}
        </View>
      ) : null}
    </View>
  );
}

export function CommandSnippetRow({
  theme,
  label,
  value,
  copyLabel,
  copiedMessage,
  copyFailedMessage,
}: {
  theme: PluginTheme;
  label: string;
  value: string;
  copyLabel: string;
  copiedMessage: string;
  copyFailedMessage: string;
}) {
  const toast = useToast();
  const handleCopy = () => {
    void copyText(value)
      .then(() => {
        toast.show(copiedMessage, { variant: "success", durationMs: 1800 });
      })
      .catch(() => {
        toast.error(copyFailedMessage);
      });
  };

  return (
    <View style={{ gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 12,
            fontWeight: "500",
          }}
        >
          {label}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${copyLabel} ${label}`}
          onPress={handleCopy}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingHorizontal: 6,
            paddingVertical: 2,
            borderRadius: 6,
            opacity: pressed ? 0.65 : 1,
          })}
        >
          <Icon name="Copy" size={12} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{copyLabel}</Text>
        </Pressable>
      </View>
      <View
        style={{
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        }}
      >
        <Text
          selectable
          style={{
            color: theme.colors.foreground,
            fontFamily: MONO_FONT,
            fontSize: 12,
            lineHeight: 18,
          }}
        >
          {value}
        </Text>
      </View>
    </View>
  );
}

export function PreflightPanel({
  theme,
  result,
  title,
  summaryText,
  sourceNote,
  stepLabels,
  recheckLabel,
  dismissLabel,
  applyLabel,
  busy,
  onRecheck,
  onDismiss,
  onApplyNow,
}: {
  theme: PluginTheme;
  result: PreflightResult;
  title: string;
  summaryText: string;
  sourceNote: string;
  stepLabels: Record<PreflightStep["id"], string>;
  recheckLabel: string;
  dismissLabel: string;
  applyLabel?: string;
  busy: boolean;
  onRecheck(): void;
  onDismiss(): void;
  onApplyNow?: () => void;
}) {
  const tone: SemanticTone = result.ok ? "success" : "danger";
  const accent = toneColor(theme, tone);

  return (
    <View
      style={{
        borderRadius: 12,
        borderWidth: 1,
        borderColor: withAlpha(accent, 0.35, theme.colors.border),
        backgroundColor: theme.colors.surface1,
        padding: 14,
        gap: 12,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
        <View style={{ flex: 1, gap: 3 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon
              name={result.ok ? "CheckCircle2" : "AlertCircle"}
              size={16}
              color={accent}
            />
            <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
              {title}
            </Text>
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
            {summaryText} · {sourceNote}
          </Text>
        </View>
        <View style={{ flexDirection: "row", gap: 6 }}>
          <ActionButton
            theme={theme}
            label={recheckLabel}
            icon="RefreshCw"
            size="compact"
            disabled={busy}
            onPress={onRecheck}
          />
          <ActionButton
            theme={theme}
            label={dismissLabel}
            variant="ghost"
            size="compact"
            onPress={onDismiss}
          />
        </View>
      </View>

      <View
        style={{
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          overflow: "hidden",
        }}
      >
        {result.steps.map((step, index) => {
          const stepColor =
            step.status === "pass"
              ? theme.colors.statusSuccess
              : step.status === "fail"
                ? theme.colors.statusDanger
                : theme.colors.foregroundMuted;
          const stepIcon =
            step.status === "pass"
              ? "CheckCircle2"
              : step.status === "fail"
                ? "XCircle"
                : "CircleDashed";

          return (
            <View
              key={step.id}
              style={{
                flexDirection: "row",
                alignItems: "flex-start",
                gap: 10,
                paddingHorizontal: 12,
                paddingVertical: 10,
                borderTopWidth: index === 0 ? 0 : 1,
                borderTopColor: theme.colors.border,
              }}
            >
              <View style={{ paddingTop: 2 }}>
                <Icon name={stepIcon} size={14} color={stepColor} />
              </View>
              <View style={{ flex: 1, gap: 2 }}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: 13,
                      fontWeight: "500",
                    }}
                  >
                    {stepLabels[step.id]}
                  </Text>
                  <Text
                    style={{
                      color: step.status === "fail" ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                      fontSize: 12,
                    }}
                  >
                    {step.summary}
                  </Text>
                </View>
                {step.detail ? (
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 12,
                      lineHeight: 17,
                    }}
                  >
                    {step.detail}
                  </Text>
                ) : null}
              </View>
            </View>
          );
        })}
      </View>

      {result.ok && onApplyNow && applyLabel ? (
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <ActionButton
            theme={theme}
            label={applyLabel}
            icon="Check"
            variant="primary"
            size="compact"
            disabled={busy}
            onPress={onApplyNow}
          />
        </View>
      ) : null}
    </View>
  );
}

/**
 * Inline two-step confirmation row for destructive or state-changing recovery actions.
 * Prevents accidental clicks without interrupting flow with a modal dialog.
 */
export function ConfirmActionRow({
  theme,
  label,
  hint,
  warning,
  actionLabel,
  confirmLabel,
  cancelLabel,
  variant = "danger",
  disabled = false,
  onConfirm,
}: {
  theme: PluginTheme;
  label: string;
  hint?: string;
  warning?: string | null;
  actionLabel: string;
  confirmLabel: string;
  cancelLabel: string;
  variant?: "danger" | "secondary";
  disabled?: boolean;
  onConfirm(): void;
}) {
  const [confirming, setConfirming] = useState(false);

  return (
    <View
      style={{
        paddingHorizontal: 14,
        paddingVertical: 12,
        gap: 10,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
            {label}
          </Text>
          {hint ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              {hint}
            </Text>
          ) : null}
          {warning ? (
            <Text style={{ color: theme.colors.statusWarning, fontSize: 12, lineHeight: 18 }}>
              {warning}
            </Text>
          ) : null}
        </View>
        {!confirming ? (
          <ActionButton
            theme={theme}
            label={actionLabel}
            variant={variant}
            size="compact"
            disabled={disabled}
            onPress={() => setConfirming(true)}
          />
        ) : null}
      </View>

      {confirming ? (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "flex-end",
            gap: 8,
            paddingTop: 8,
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
          }}
        >
          <ActionButton
            theme={theme}
            label={cancelLabel}
            variant="ghost"
            size="compact"
            disabled={disabled}
            onPress={() => setConfirming(false)}
          />
          <ActionButton
            theme={theme}
            label={confirmLabel}
            icon="AlertTriangle"
            variant={variant === "danger" ? "danger" : "primary"}
            size="compact"
            disabled={disabled}
            onPress={() => {
              setConfirming(false);
              onConfirm();
            }}
          />
        </View>
      ) : null}
    </View>
  );
}

export function CollapsibleToggleHeader({
  theme,
  title,
  summary,
  summaryTone = "neutral",
  expanded,
  onToggle,
}: {
  theme: PluginTheme;
  title: string;
  summary: string;
  summaryTone?: SemanticTone;
  expanded: boolean;
  onToggle(): void;
}) {
  const color = toneColor(theme, summaryTone);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ expanded }}
      onPress={onToggle}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
        paddingHorizontal: 14,
        paddingVertical: 12,
        opacity: pressed ? 0.75 : 1,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1 }}>
        <Icon
          name={expanded ? "ChevronDown" : "ChevronRight"}
          size={15}
          color={theme.colors.foregroundMuted}
        />
        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>
          {title}
        </Text>
      </View>
      <Text
        style={{
          color: summaryTone === "neutral" ? theme.colors.foregroundMuted : color,
          fontSize: 12,
          fontWeight: summaryTone === "neutral" ? "400" : "600",
        }}
        numberOfLines={1}
      >
        {summary}
      </Text>
    </Pressable>
  );
}

export function RowDivider({ theme }: { theme: PluginTheme }) {
  return <View style={{ height: 1, backgroundColor: theme.colors.border }} />;
}
