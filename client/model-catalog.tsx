import { useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import {
  copyText,
  Icon,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  useToast,
  type SettingsInputHandle,
} from "@getpaseo/plugin/client/ui";
import type { CatalogModel, CatalogSummary } from "../shared/rpc";
import {
  ActionButton,
  MONO_FONT,
  RowDivider,
  StatusPill,
  withAlpha,
  type PluginTheme,
} from "./components";
import { messages } from "./messages";

const PAGE_SIZE = 25;

function normalizeCatalogEntries(catalog: CatalogSummary): CatalogModel[] {
  const entries: CatalogModel[] =
    catalog.modelDetails && catalog.modelDetails.length > 0
      ? [...catalog.modelDetails]
      : catalog.models.map((id) => ({ id, name: id, levels: [] }));

  if (!catalog.defaultModel) return entries;
  const defaultId = catalog.defaultModel;
  const pinned = entries.find((item) => item.id === defaultId);
  if (!pinned) return entries;
  return [pinned, ...entries.filter((item) => item.id !== defaultId)];
}

export function ModelCatalogSection({
  theme,
  compact,
  catalog,
}: {
  theme: PluginTheme;
  compact: boolean;
  catalog: CatalogSummary;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const [filter, setFilter] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const searchRef = useRef<SettingsInputHandle>(null);

  const entries = useMemo(() => normalizeCatalogEntries(catalog), [catalog]);
  const query = filter.trim().toLowerCase();

  const matches = useMemo(() => {
    if (!query) return entries;
    return entries.filter((item) => {
      if (item.id.toLowerCase().includes(query)) return true;
      if (item.name.toLowerCase().includes(query)) return true;
      return item.levels.some((level) => level.toLowerCase().includes(query));
    });
  }, [entries, query]);

  const visible = matches.slice(0, limit);
  const remaining = Math.max(0, matches.length - visible.length);

  const handleCopyModel = (modelId: string) => {
    void copyText(modelId)
      .then(() => {
        toast.show(`${t("statusBar.copied")} · ${modelId}`, {
          variant: "success",
          durationMs: 1800,
        });
      })
      .catch(() => {
        toast.error(t("statusBar.copyFailed"));
      });
  };

  return (
    <SettingsSection
      title={`${t("sections.models")} · ${catalog.modelCount}`}
      trailing={
        catalog.defaultLevel ? (
          <StatusPill
            theme={theme}
            label={t("catalog.defaultLevelTag", { level: catalog.defaultLevel })}
            tone="neutral"
          />
        ) : undefined
      }
    >
      <SettingsCard>
        <SettingsInput
          ref={searchRef}
          label={t("catalog.showingCount", { shown: visible.length, total: matches.length })}
          hint={t("catalog.tapHint")}
          placeholder={t("catalog.searchPlaceholder")}
          onChangeText={(text: string) => {
            setFilter(text);
            setLimit(PAGE_SIZE);
          }}
        />

        {query.length > 0 ? (
          <View
            style={{
              flexDirection: "row",
              justifyContent: "flex-end",
              paddingHorizontal: 14,
              paddingBottom: 10,
            }}
          >
            <ActionButton
              theme={theme}
              label={t("catalog.clearSearch")}
              icon="X"
              variant="ghost"
              size="compact"
              onPress={() => {
                setFilter("");
                setLimit(PAGE_SIZE);
                searchRef.current?.replaceText("");
              }}
            />
          </View>
        ) : null}

        {visible.length === 0 ? (
          <View style={{ paddingHorizontal: 14, paddingVertical: 18, alignItems: "center", gap: 6 }}>
            <Icon name="Search" size={18} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
              {t("catalog.noMatches", { query: filter.trim() })}
            </Text>
          </View>
        ) : (
          <View>
            {visible.map((model, index) => {
              const isDefault = model.id === catalog.defaultModel;
              const showSeparateId = model.name !== model.id;
              return (
                <View key={model.id}>
                  {index > 0 ? <RowDivider theme={theme} /> : null}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${model.name} (${model.id})`}
                    onPress={() => handleCopyModel(model.id)}
                    style={({ pressed }) => ({
                      paddingHorizontal: 14,
                      paddingVertical: compact ? 10 : 11,
                      backgroundColor: pressed
                        ? theme.colors.surface2
                        : isDefault
                          ? withAlpha(theme.colors.accent, 0.06, theme.colors.surface1)
                          : "transparent",
                      gap: 6,
                    })}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <View style={{ flex: 1, gap: 2 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                          <Text
                            style={{
                              color: theme.colors.foreground,
                              fontSize: 13,
                              fontWeight: isDefault ? "600" : "500",
                            }}
                          >
                            {model.name}
                          </Text>
                          {isDefault ? (
                            <StatusPill theme={theme} label={t("catalog.defaultTag")} tone="accent" />
                          ) : null}
                        </View>
                        {showSeparateId ? (
                          <Text
                            style={{
                              color: theme.colors.foregroundMuted,
                              fontFamily: MONO_FONT,
                              fontSize: 11,
                            }}
                          >
                            {model.id}
                          </Text>
                        ) : null}
                      </View>
                      <Icon name="Copy" size={13} color={theme.colors.foregroundMuted} />
                    </View>

                    {model.levels.length > 0 ? (
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                        {model.levels.map((level) => (
                          <View
                            key={level}
                            style={{
                              paddingHorizontal: 7,
                              paddingVertical: 2,
                              borderRadius: 6,
                              borderWidth: 1,
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surface0,
                            }}
                          >
                            <Text
                              style={{
                                color: theme.colors.foregroundMuted,
                                fontSize: 11,
                                fontWeight: "500",
                              }}
                            >
                              {level}
                            </Text>
                          </View>
                        ))}
                      </View>
                    ) : null}
                  </Pressable>
                </View>
              );
            })}
          </View>
        )}

        {remaining > 0 ? (
          <>
            <RowDivider theme={theme} />
            <View
              style={{
                paddingHorizontal: 14,
                paddingVertical: 10,
                flexDirection: "row",
                justifyContent: "center",
              }}
            >
              <ActionButton
                theme={theme}
                label={t("catalog.showMore", { remaining })}
                icon="ChevronDown"
                variant="secondary"
                size="compact"
                onPress={() => setLimit((value) => value + PAGE_SIZE)}
              />
            </View>
          </>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}
