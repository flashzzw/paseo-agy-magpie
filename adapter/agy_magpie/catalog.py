from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


class NoCatalogRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


urlopen = build_opener(ProxyHandler({}), NoCatalogRedirect()).open


class CatalogError(RuntimeError):
    """A catalog failure with a stable code and no response body."""

    def __init__(
        self,
        code: str,
        *,
        status_code: int | None = None,
        field: str | None = None,
    ) -> None:
        self.code = code
        self.status_code = status_code
        self.field = field
        parts = [code]
        if status_code is not None:
            parts.append(f"status={status_code}")
        if field is not None:
            parts.append(f"field={field}")
        super().__init__(": ".join(parts))


@dataclass(frozen=True, slots=True)
class Model:
    id: str
    name: str
    levels: tuple[str, ...]
    context_window: int | None = None
    max_output_tokens: int | None = None
    supports_tools: bool | None = None
    input_modalities: tuple[str, ...] = ()
    output_modalities: tuple[str, ...] = ()
    supported_parameters: tuple[str, ...] = ()

    def as_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "id": self.id,
            "name": self.name,
            "levels": list(self.levels),
        }
        if self.context_window is not None:
            data["context_window"] = self.context_window
        if self.max_output_tokens is not None:
            data["max_output_tokens"] = self.max_output_tokens
        if self.supports_tools is not None:
            data["supports_tools"] = self.supports_tools
        if self.input_modalities or self.output_modalities:
            data["modalities"] = {
                "input": list(self.input_modalities),
                "output": list(self.output_modalities),
            }
        if self.supported_parameters:
            data["supported_parameters"] = list(self.supported_parameters)
        return data


@dataclass(frozen=True, slots=True)
class Catalog:
    models: tuple[Model, ...]
    default_model: str
    default_level: str

    def __post_init__(self) -> None:
        models = tuple(sorted(self.models, key=lambda model: model.id))
        object.__setattr__(self, "models", models)
        if not models:
            raise ValueError("a catalog must contain at least one model")
        by_id = {model.id: model for model in models}
        if self.default_model not in by_id:
            raise ValueError("default_model must name a catalog model")
        if self.default_level != "auto":
            selected = by_id[self.default_model]
            if self.default_level not in selected.levels:
                raise ValueError("default_level must be auto or a selected model level")

    def as_dict(self) -> dict[str, Any]:
        return {
            "models": [model.as_dict() for model in self.models],
            "default_model": self.default_model,
            "default_level": self.default_level,
        }


@dataclass(frozen=True, slots=True)
class _MagpieEntry:
    model_id: str
    thinking_level: str | None


def _settings_error(
    code: str,
    *,
    field: str | None = None,
) -> CatalogError:
    return CatalogError(code, field=field)


def _read_magpie_settings(
    settings_file: Path,
) -> tuple[
    dict[str, _MagpieEntry],
    set[str],
    dict[str, tuple[str, ...]],
    str | None,
]:
    try:
        raw = settings_file.read_text(encoding="utf-8-sig")
    except OSError as exc:
        raise _settings_error("settings_unreadable") from None

    try:
        settings = json.loads(raw)
    except (json.JSONDecodeError, UnicodeError) as exc:
        raise _settings_error("settings_invalid_json") from None
    if not isinstance(settings, dict):
        raise _settings_error("settings_invalid_payload", field="settings")

    custom_config = settings.get("customModelsConfig")
    if custom_config is None:
        custom_models: object = {}
    elif not isinstance(custom_config, dict):
        raise _settings_error(
            "settings_invalid_payload",
            field="customModelsConfig",
        )
    else:
        custom_models = custom_config.get("customModels", {})
    if not isinstance(custom_models, dict):
        raise _settings_error(
            "settings_invalid_payload",
            field="customModelsConfig.customModels",
        )

    entries: dict[str, _MagpieEntry] = {}
    base_model_ids: set[str] = set()
    fallback_levels: dict[str, list[str]] = {}

    for alias, value in custom_models.items():
        if not isinstance(alias, str) or not alias.startswith("magpie/"):
            continue
        if not isinstance(value, dict):
            raise _settings_error(
                "settings_invalid_payload",
                field=f"customModelsConfig.customModels.{alias}",
            )

        model_id = value.get("modelName")
        if not isinstance(model_id, str) or not model_id:
            raise _settings_error(
                "settings_invalid_payload",
                field=f"customModelsConfig.customModels.{alias}.modelName",
            )

        thinking_value = value.get("thinkingLevel")
        if thinking_value is None:
            thinking_level = None
        elif isinstance(thinking_value, str):
            thinking_level = thinking_value
        else:
            raise _settings_error(
                "settings_invalid_payload",
                field=f"customModelsConfig.customModels.{alias}.thinkingLevel",
            )
        if thinking_level is not None and not thinking_level.strip():
            raise _settings_error(
                "settings_invalid_payload",
                field=f"customModelsConfig.customModels.{alias}.thinkingLevel",
            )

        entries[alias] = _MagpieEntry(model_id, thinking_level)
        if thinking_level is None and alias == f"magpie/{model_id}":
            base_model_ids.add(model_id)
        if thinking_level is not None:
            fallback_levels.setdefault(model_id, []).append(thinking_level)

    selected_model = settings.get("model")
    if selected_model is not None and not isinstance(selected_model, str):
        raise _settings_error("settings_invalid_payload", field="model")

    frozen_fallbacks = {
        model_id: _unique_strings(
            levels,
            field=f"customModelsConfig.customModels.{model_id}",
        )
        for model_id, levels in fallback_levels.items()
    }
    return entries, base_model_ids, frozen_fallbacks, selected_model


def _models_endpoint(gateway_url: str) -> str:
    parts = urlsplit(gateway_url)
    if parts.scheme not in {"http", "https"} or not parts.netloc:
        raise CatalogError("gateway_invalid_url")
    path = parts.path.rstrip("/") + "/v1/models"
    return urlunsplit((parts.scheme, parts.netloc, path, "", ""))


def _fetch_models(
    gateway_url: str,
    token: str,
    timeout: float,
) -> list[dict[str, Any]]:
    endpoint = _models_endpoint(gateway_url)
    try:
        request = Request(
            endpoint,
            headers={
                "Accept": "application/json",
                "Authorization": f"Bearer {token}",
                "User-Agent": "agy-magpie-catalog/1",
            },
            method="GET",
        )
    except (TypeError, ValueError) as exc:
        raise CatalogError("gateway_invalid_request") from None

    try:
        with urlopen(request, timeout=timeout) as response:
            status = getattr(response, "status", None)
            if isinstance(status, int) and not 200 <= status < 300:
                raise CatalogError("gateway_http_error", status_code=status)
            payload = response.read(4 * 1024 * 1024 + 1)
    except HTTPError as exc:
        exc.close()
        raise CatalogError(
            "gateway_http_error",
            status_code=exc.code if isinstance(exc.code, int) else None,
        ) from None
    except CatalogError:
        raise
    except (URLError, OSError, TimeoutError) as exc:
        raise CatalogError("gateway_unreachable") from None

    if len(payload) > 4 * 1024 * 1024:
        raise CatalogError("gateway_catalog_too_large")
    try:
        decoded = json.loads(payload)
    except (json.JSONDecodeError, TypeError, UnicodeError) as exc:
        raise CatalogError("gateway_invalid_json") from None
    if not isinstance(decoded, dict) or not isinstance(decoded.get("data"), list):
        raise CatalogError("gateway_invalid_payload", field="data")

    models: list[dict[str, Any]] = []
    for index, value in enumerate(decoded["data"]):
        if not isinstance(value, dict):
            raise CatalogError(
                "gateway_invalid_payload",
                field=f"data.{index}",
            )
        models.append(value)
    return models


def _unique_strings(values: Any, *, field: str) -> tuple[str, ...]:
    if values is None:
        return ()
    if not isinstance(values, list):
        raise CatalogError("gateway_invalid_payload", field=field)

    seen: set[str] = set()
    result: list[str] = []
    for index, value in enumerate(values):
        if not isinstance(value, str) or not value:
            raise CatalogError(
                "gateway_invalid_payload",
                field=f"{field}.{index}",
            )
        if value not in seen:
            seen.add(value)
            result.append(value)
    return tuple(result)


def _remote_levels(
    entry: dict[str, Any],
    fallback: tuple[str, ...],
) -> tuple[str, ...]:
    if "reasoning_levels" in entry:
        values = entry["reasoning_levels"]
        if not isinstance(values, list):
            raise CatalogError(
                "gateway_invalid_payload",
                field="reasoning_levels",
            )
        return _unique_strings(
            values,
            field="reasoning_levels",
        )
    if "supported_reasoning_levels" in entry:
        values = entry["supported_reasoning_levels"]
        if values is None or not isinstance(values, list):
            raise CatalogError(
                "gateway_invalid_payload",
                field="supported_reasoning_levels",
            )
        efforts: list[str] = []
        for index, value in enumerate(values):
            if not isinstance(value, dict):
                raise CatalogError(
                    "gateway_invalid_payload",
                    field=f"supported_reasoning_levels.{index}",
                )
            effort = value.get("effort")
            if not isinstance(effort, str) or not effort:
                raise CatalogError(
                    "gateway_invalid_payload",
                    field=f"supported_reasoning_levels.{index}.effort",
                )
            efforts.append(effort)
        return _unique_strings(
            efforts,
            field="supported_reasoning_levels",
        )
    return fallback


def _optional_positive_int(
    entry: dict[str, Any],
    field: str,
) -> int | None:
    value = entry.get(field)
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise CatalogError("gateway_invalid_payload", field=field)
    return value


def _optional_strings(
    value: Any,
    *,
    field: str,
) -> tuple[str, ...]:
    if value is None:
        return ()
    return _unique_strings(value, field=field)


def _model_from_remote(
    entry: dict[str, Any],
    fallback_levels: tuple[str, ...],
) -> Model:
    model_id = entry.get("id")
    if not isinstance(model_id, str) or not model_id:
        raise CatalogError("gateway_invalid_payload", field="id")

    display_name = entry.get("display_name")
    if display_name is None or display_name == "":
        display_name = entry.get("name")
    if display_name is not None and not isinstance(display_name, str):
        raise CatalogError("gateway_invalid_payload", field="display_name")
    name = display_name or model_id

    context_window = _optional_positive_int(entry, "context_window")
    if context_window is None:
        context_window = _optional_positive_int(entry, "context_length")
    if context_window is None:
        context_window = _optional_positive_int(entry, "max_input_tokens")

    tool_call = entry.get("tool_call")
    if tool_call is not None and not isinstance(tool_call, bool):
        raise CatalogError("gateway_invalid_payload", field="tool_call")
    supported_parameters = _optional_strings(
        entry.get("supported_parameters"),
        field="supported_parameters",
    )
    if isinstance(tool_call, bool):
        supports_tools = tool_call
    elif "supported_parameters" in entry:
        supports_tools = "tools" in supported_parameters
    else:
        supports_tools = None

    modalities = entry.get("modalities")
    if modalities is None:
        input_modalities: tuple[str, ...] = ()
        output_modalities: tuple[str, ...] = ()
    elif not isinstance(modalities, dict):
        raise CatalogError("gateway_invalid_payload", field="modalities")
    else:
        input_modalities = _optional_strings(
            modalities.get("input"),
            field="modalities.input",
        )
        output_modalities = _optional_strings(
            modalities.get("output"),
            field="modalities.output",
        )

    return Model(
        id=model_id,
        name=name,
        levels=_remote_levels(entry, fallback_levels),
        context_window=context_window,
        max_output_tokens=_optional_positive_int(
            entry,
            "max_output_tokens",
        ),
        supports_tools=supports_tools,
        input_modalities=input_modalities,
        output_modalities=output_modalities,
        supported_parameters=supported_parameters,
    )


def load_catalog(
    gateway_url: str,
    token: str,
    settings_file: Path,
    timeout: float = 5.0,
) -> Catalog:
    """Load the models AGY can use from Magpie and their visible metadata."""

    entries, base_model_ids, fallback_levels, selected_alias = (
        _read_magpie_settings(Path(settings_file))
    )
    remote_entries = _fetch_models(gateway_url, token, timeout)

    remote_by_id: dict[str, dict[str, Any]] = {}
    for entry in remote_entries:
        model_id = entry.get("id")
        if not isinstance(model_id, str) or not model_id:
            raise CatalogError("gateway_invalid_payload", field="id")
        if model_id in remote_by_id:
            raise CatalogError(
                "gateway_invalid_payload",
                field=f"duplicate id {model_id}",
            )
        remote_by_id[model_id] = entry

    models: list[Model] = []
    for model_id in sorted(remote_by_id):
        if model_id not in base_model_ids:
            continue
        models.append(
            _model_from_remote(
                remote_by_id[model_id],
                fallback_levels.get(model_id, ()),
            )
        )
    if not models:
        raise CatalogError("empty_model_intersection")

    by_id = {model.id: model for model in models}
    selected_entry = entries.get(selected_alias) if selected_alias else None
    if selected_entry is not None and selected_entry.model_id in by_id:
        default_model = selected_entry.model_id
        default_level = selected_entry.thinking_level or "auto"
    else:
        default_model = models[0].id
        default_level = "auto"

    selected = by_id[default_model]
    if default_level != "auto" and default_level not in selected.levels:
        default_level = "auto"

    return Catalog(
        models=tuple(models),
        default_model=default_model,
        default_level=default_level,
    )


__all__ = ["Catalog", "CatalogError", "Model", "load_catalog"]
