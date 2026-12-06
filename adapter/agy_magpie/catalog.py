from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, TypeVar
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from .config import normalize_gateway_url

_T = TypeVar("_T")
_SETTINGS_PAYLOAD = "settings_invalid_payload"
_GATEWAY_PAYLOAD = "gateway_invalid_payload"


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


def _require_type(value: Any, kind: type[_T], field: str, *, code: str = _GATEWAY_PAYLOAD) -> _T:
    if not isinstance(value, kind):
        raise CatalogError(code, field=field)
    return value


def _optional_type(value: Any, kind: type[_T], field: str, *, code: str = _GATEWAY_PAYLOAD) -> _T | None:
    return None if value is None else _require_type(value, kind, field, code=code)


def _require_string(value: Any, field: str, *, code: str = _GATEWAY_PAYLOAD) -> str:
    if not isinstance(value, str) or not value:
        raise CatalogError(code, field=field)
    return value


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
    except OSError:
        raise CatalogError("settings_unreadable") from None
    except UnicodeError:
        raise CatalogError("settings_invalid_json") from None

    try:
        settings = json.loads(raw)
    except (json.JSONDecodeError, UnicodeError):
        raise CatalogError("settings_invalid_json") from None
    settings = _require_type(settings, dict, "settings", code=_SETTINGS_PAYLOAD)

    custom_config = _optional_type(settings.get("customModelsConfig"), dict, "customModelsConfig",
                                   code=_SETTINGS_PAYLOAD)
    custom_models = _require_type((custom_config or {}).get("customModels", {}), dict,
                                  "customModelsConfig.customModels", code=_SETTINGS_PAYLOAD)

    entries: dict[str, _MagpieEntry] = {}
    base_model_ids: set[str] = set()
    fallback_levels: dict[str, list[str]] = {}

    for alias, value in custom_models.items():
        if not isinstance(alias, str) or not alias.startswith("magpie/"):
            continue
        field = f"customModelsConfig.customModels.{alias}"
        value = _require_type(value, dict, field, code=_SETTINGS_PAYLOAD)
        model_id = _require_string(value.get("modelName"), f"{field}.modelName", code=_SETTINGS_PAYLOAD)
        thinking_field = f"{field}.thinkingLevel"
        thinking_level = _optional_type(value.get("thinkingLevel"), str, thinking_field, code=_SETTINGS_PAYLOAD)
        if thinking_level is not None and not thinking_level.strip():
            raise CatalogError(_SETTINGS_PAYLOAD, field=thinking_field)

        entries[alias] = _MagpieEntry(model_id, thinking_level)
        if thinking_level is None and alias == f"magpie/{model_id}":
            base_model_ids.add(model_id)
        if thinking_level is not None:
            fallback_levels.setdefault(model_id, []).append(thinking_level)

    selected_model = _optional_type(settings.get("model"), str, "model", code=_SETTINGS_PAYLOAD)

    frozen_fallbacks = {
        model_id: _unique_strings(
            levels,
            field=f"customModelsConfig.customModels.{model_id}",
        )
        for model_id, levels in fallback_levels.items()
    }
    return entries, base_model_ids, frozen_fallbacks, selected_model


def _models_endpoint(gateway_url: str) -> str:
    try:
        return normalize_gateway_url(gateway_url) + "/v1/models"
    except ValueError:
        raise CatalogError("gateway_invalid_url") from None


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
    values = _require_type(values, list, field)

    seen: set[str] = set()
    result: list[str] = []
    for index, value in enumerate(values):
        value = _require_string(value, f"{field}.{index}")
        if value not in seen:
            seen.add(value)
            result.append(value)
    return tuple(result)


def _remote_levels(
    entry: dict[str, Any],
    fallback: tuple[str, ...],
) -> tuple[str, ...]:
    if "reasoning_levels" in entry:
        values = _require_type(entry["reasoning_levels"], list, "reasoning_levels")
        return _unique_strings(values, field="reasoning_levels")
    if "supported_reasoning_levels" in entry:
        values = _require_type(entry["supported_reasoning_levels"], list, "supported_reasoning_levels")
        efforts: list[str] = []
        for index, value in enumerate(values):
            field = f"supported_reasoning_levels.{index}"
            value = _require_type(value, dict, field)
            efforts.append(_require_string(value.get("effort"), f"{field}.effort"))
        return tuple(dict.fromkeys(efforts))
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


def _model_from_remote(
    entry: dict[str, Any],
    fallback_levels: tuple[str, ...],
) -> Model:
    model_id = _require_string(entry.get("id"), "id")

    display_name = entry.get("display_name")
    if display_name is None or display_name == "":
        display_name = entry.get("name")
    name = _optional_type(display_name, str, "display_name") or model_id

    context_window = _optional_positive_int(entry, "context_window")
    if context_window is None:
        context_window = _optional_positive_int(entry, "context_length")
    if context_window is None:
        context_window = _optional_positive_int(entry, "max_input_tokens")

    tool_call = _optional_type(entry.get("tool_call"), bool, "tool_call")
    supported_parameters = _unique_strings(
        entry.get("supported_parameters"),
        field="supported_parameters",
    )
    if tool_call is not None:
        supports_tools = tool_call
    elif "supported_parameters" in entry:
        supports_tools = "tools" in supported_parameters
    else:
        supports_tools = None

    modalities = _optional_type(entry.get("modalities"), dict, "modalities") or {}
    input_modalities = _unique_strings(modalities.get("input"), field="modalities.input")
    output_modalities = _unique_strings(modalities.get("output"), field="modalities.output")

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
        model_id = _require_string(entry.get("id"), "id")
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
