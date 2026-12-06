from __future__ import annotations

import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError, URLError

from agy_magpie.catalog import Catalog, CatalogError, Model, load_catalog


class FakeResponse:
    def __init__(self, payload: bytes, status: int = 200) -> None:
        self.payload = payload
        self.status = status

    def __enter__(self) -> FakeResponse:
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def read(self, size: int = -1) -> bytes:
        return self.payload if size < 0 else self.payload[:size]


def response(models: list[dict[str, object]], status: int = 200) -> FakeResponse:
    return FakeResponse(
        json.dumps({"object": "list", "data": models}).encode("utf-8"),
        status=status,
    )


class CatalogTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.settings_file = Path(self.temp_dir.name) / "settings.json"

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_catalog_does_not_forward_gateway_credentials_on_redirect(self):
        self.write_settings([('alpha/twin', None)], 'magpie/alpha/twin')
        paths = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                paths.append(self.path)
                self.send_response(302 if self.path == '/v1/models' else 404)
                self.send_header('Location', '/redirected')
                self.end_headers()

        with HTTPServer(('127.0.0.1', 0), Handler) as server:
            worker = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.03}, daemon=True)
            worker.start()
            try:
                with self.assertRaises(CatalogError) as failure:
                    load_catalog(f'http://127.0.0.1:{server.server_port}', 'fixture-key', self.settings_file)
                self.assertEqual(failure.exception.status_code, 302)
                self.assertEqual(paths, ['/v1/models'])
            finally:
                server.shutdown()
                worker.join(timeout=2)

    def write_settings(
        self,
        models: list[tuple[str, str | None]],
        selected: str | None,
    ) -> None:
        custom: dict[str, dict[str, str]] = {}
        for model_id, level in models:
            alias = f"magpie/{model_id}"
            value = {
                "apiProvider": "API_PROVIDER_GOOGLE_GEMINI",
                "modelName": model_id,
            }
            if level is None:
                custom[alias] = value
            else:
                custom[f"{alias}:{level}"] = {
                    **value,
                    "thinkingLevel": level,
                }
        payload: dict[str, object] = {
            "customModelsConfig": {"customModels": custom},
        }
        if selected is not None:
            payload["model"] = selected
        self.settings_file.write_text(
            json.dumps(payload),
            encoding="utf-8",
        )

    def test_keeps_same_display_name_apart_by_full_id(self) -> None:
        self.write_settings(
            [
                ("alpha/twin", None),
                ("alpha/twin", "low"),
                ("beta/twin", None),
                ("beta/twin", "medium"),
            ],
            "magpie/beta/twin:medium",
        )
        remote = response(
            [
                {"id": "beta/twin", "display_name": "Shared name"},
                {
                    "id": "alpha/twin",
                    "display_name": "Shared name",
                    "reasoning_levels": ["low", "medium"],
                },
            ]
        )

        with patch("agy_magpie.catalog.urlopen", return_value=remote):
            catalog = load_catalog(
                "https://gateway.example/base/",
                "test-token",
                self.settings_file,
            )

        self.assertEqual(
            [model.id for model in catalog.models],
            ["alpha/twin", "beta/twin"],
        )
        self.assertEqual(
            [model.name for model in catalog.models],
            ["Shared name", "Shared name"],
        )
        self.assertEqual(catalog.default_model, "beta/twin")
        self.assertEqual(catalog.default_level, "medium")

    def test_reads_every_visible_remote_field_and_request_metadata(self) -> None:
        self.write_settings(
            [
                ("acme/hero", None),
                ("acme/hero", "low"),
                ("acme/hero", "high"),
            ],
            "magpie/acme/hero:high",
        )
        remote = response(
            [
                {
                    "id": "acme/hero",
                    "display_name": "Hero",
                    "reasoning_levels": ["medium", "high"],
                    "supported_reasoning_levels": [
                        {"effort": "medium"},
                        {"effort": "high"},
                    ],
                    "context_window": 131072,
                    "max_output_tokens": 16384,
                    "tool_call": True,
                    "supported_parameters": ["tools", "tool_choice"],
                    "modalities": {
                        "input": ["text", "image"],
                        "output": ["text"],
                    },
                }
            ]
        )

        with patch(
            "agy_magpie.catalog.urlopen",
            return_value=remote,
        ) as opened:
            catalog = load_catalog(
                "https://gateway.example/base/",
                "test-token",
                self.settings_file,
                timeout=2.5,
            )

        request = opened.call_args.args[0]
        self.assertEqual(
            request.full_url,
            "https://gateway.example/base/v1/models",
        )
        self.assertEqual(
            request.get_header("Authorization"),
            "Bearer test-token",
        )
        self.assertEqual(opened.call_args.kwargs["timeout"], 2.5)

        model = catalog.models[0]
        self.assertEqual(model.id, "acme/hero")
        self.assertEqual(model.name, "Hero")
        self.assertEqual(model.levels, ("medium", "high"))
        self.assertEqual(model.context_window, 131072)
        self.assertEqual(model.max_output_tokens, 16384)
        self.assertIs(model.supports_tools, True)
        self.assertEqual(model.input_modalities, ("text", "image"))
        self.assertEqual(model.output_modalities, ("text",))
        self.assertEqual(
            model.supported_parameters,
            ("tools", "tool_choice"),
        )
        self.assertEqual(catalog.default_level, "high")
        self.assertEqual(
            catalog.as_dict(),
            {
                "models": [
                    {
                        "id": "acme/hero",
                        "name": "Hero",
                        "levels": ["medium", "high"],
                        "context_window": 131072,
                        "max_output_tokens": 16384,
                        "supports_tools": True,
                        "modalities": {
                            "input": ["text", "image"],
                            "output": ["text"],
                        },
                        "supported_parameters": ["tools", "tool_choice"],
                    }
                ],
                "default_model": "acme/hero",
                "default_level": "high",
            },
        )

    def test_explicit_empty_levels_win_and_presets_are_the_only_fallback(
        self,
    ) -> None:
        self.write_settings(
            [
                ("acme/plain", None),
                ("acme/plain", "low"),
                ("acme/plain", "high"),
                ("acme/preset", None),
                ("acme/preset", "low"),
                ("acme/preset", "high"),
                ("acme/selected", None),
                ("acme/selected", "max"),
            ],
            "magpie/acme/selected:max",
        )
        remote = response(
            [
                {
                    "id": "acme/plain",
                    "display_name": "No effort",
                    "reasoning_levels": [],
                    "supported_reasoning_levels": [],
                },
                {
                    "id": "acme/preset",
                    "display_name": "Preset efforts",
                },
                {
                    "id": "acme/selected",
                    "display_name": "Selected effort",
                    "reasoning_levels": ["low", "high"],
                },
            ]
        )

        with patch("agy_magpie.catalog.urlopen", return_value=remote):
            catalog = load_catalog(
                "https://gateway.example",
                "test-token",
                self.settings_file,
            )

        models = {model.id: model for model in catalog.models}
        self.assertEqual(models["acme/plain"].levels, ())
        self.assertEqual(models["acme/preset"].levels, ("low", "high"))
        self.assertEqual(models["acme/selected"].levels, ("low", "high"))
        self.assertEqual(catalog.default_model, "acme/selected")
        self.assertEqual(catalog.default_level, "auto")
        self.assertNotIn("xhigh", catalog.as_dict()["models"][0]["levels"])

    def test_supported_levels_objects_are_used_when_flat_levels_are_absent(
        self,
    ) -> None:
        self.write_settings([("acme/hero", None)], "magpie/acme/hero")
        remote = response(
            [
                {
                    "id": "acme/hero",
                    "supported_reasoning_levels": [
                        {"effort": "minimal"},
                        {"effort": "high"},
                    ],
                }
            ]
        )

        with patch("agy_magpie.catalog.urlopen", return_value=remote):
            catalog = load_catalog(
                "https://gateway.example",
                "test-token",
                self.settings_file,
            )

        self.assertEqual(catalog.models[0].name, "acme/hero")
        self.assertEqual(catalog.models[0].levels, ("minimal", "high"))
        self.assertEqual(catalog.default_level, "auto")

    def test_remote_removal_falls_back_and_empty_intersection_is_an_error(
        self,
    ) -> None:
        self.write_settings(
            [
                ("acme/kept", None),
                ("acme/gone", None),
            ],
            "magpie/acme/gone",
        )
        kept = response([{"id": "acme/kept"}])

        with patch("agy_magpie.catalog.urlopen", return_value=kept):
            catalog = load_catalog(
                "https://gateway.example",
                "test-token",
                self.settings_file,
            )

        self.assertEqual([model.id for model in catalog.models], ["acme/kept"])
        self.assertEqual(catalog.default_model, "acme/kept")
        self.assertEqual(catalog.default_level, "auto")

        with patch("agy_magpie.catalog.urlopen", return_value=response([])):
            with self.assertRaises(CatalogError) as raised:
                load_catalog(
                    "https://gateway.example",
                    "test-token",
                    self.settings_file,
                )
        self.assertEqual(raised.exception.code, "empty_model_intersection")

    def test_bad_payloads_raise_stable_diagnostics_without_secrets(self) -> None:
        self.write_settings([("acme/hero", None)], "magpie/acme/hero")
        cases = [
            (
                FakeResponse(b"{not-json"),
                "gateway_invalid_json",
            ),
            (
                FakeResponse(b'{"data": {}}'),
                "gateway_invalid_payload",
            ),
            (
                response(
                    [
                        {
                            "id": "acme/hero",
                            "reasoning_levels": "high",
                        }
                    ]
                ),
                "gateway_invalid_payload",
            ),
            (
                response(
                    [
                        {
                            "id": "acme/hero",
                            "reasoning_levels": None,
                        }
                    ]
                ),
                "gateway_invalid_payload",
            ),
        ]

        for fake, code in cases:
            with self.subTest(code=code, payload=fake.payload):
                with patch(
                    "agy_magpie.catalog.urlopen",
                    return_value=fake,
                ):
                    with self.assertRaises(CatalogError) as raised:
                        load_catalog(
                            "https://gateway.example",
                            "super-secret-token",
                            self.settings_file,
                        )
                self.assertEqual(raised.exception.code, code)
                self.assertNotIn(
                    "super-secret-token",
                    str(raised.exception),
                )

        http_error = HTTPError(
            "https://gateway.example/v1/models",
            401,
            "rejected",
            hdrs=None,
            fp=None,
        )
        with patch("agy_magpie.catalog.urlopen", side_effect=http_error):
            with self.assertRaises(CatalogError) as raised:
                load_catalog(
                    "https://gateway.example",
                    "super-secret-token",
                    self.settings_file,
                )
        self.assertEqual(raised.exception.code, "gateway_http_error")
        self.assertEqual(raised.exception.status_code, 401)
        self.assertNotIn("super-secret-token", str(raised.exception))

    def test_settings_read_and_decode_failures_have_distinct_codes(self) -> None:
        cases = (
            (None, "settings_unreadable"),
            (b"\xef\xbb\xbf{\xff}", "settings_invalid_json"),
            (b"{", "settings_invalid_json"),
        )
        with patch("agy_magpie.catalog.urlopen") as opened:
            for payload, code in cases:
                with self.subTest(payload=payload):
                    if payload is not None:
                        self.settings_file.write_bytes(payload)
                    with self.assertRaises(CatalogError) as failure:
                        load_catalog("https://gateway.example", "test-token", self.settings_file)
                    self.assertEqual(failure.exception.code, code)
            opened.assert_not_called()

    def test_catalog_helpers_keep_a_stable_sorted_shape(self) -> None:
        models = (
            Model(id="z/model", name="Z", levels=()),
            Model(id="a/model", name="A", levels=("low",)),
        )
        catalog = Catalog(
            models=models,
            default_model="a/model",
            default_level="auto",
        )

        self.assertEqual(
            catalog.as_dict(),
            {
                "models": [
                    {"id": "a/model", "name": "A", "levels": ["low"]},
                    {"id": "z/model", "name": "Z", "levels": []},
                ],
                "default_model": "a/model",
                "default_level": "auto",
            },
        )

    def test_network_error_has_a_stable_code(self) -> None:
        self.write_settings([("acme/hero", None)], None)
        with patch("agy_magpie.catalog.urlopen", side_effect=URLError("unavailable")):
            with self.assertRaises(CatalogError) as failure:
                load_catalog("https://gateway.example", "test-token", self.settings_file)
        self.assertEqual(failure.exception.code, "gateway_unreachable")

    def test_rejects_catalog_larger_than_four_mebibytes(self) -> None:
        self.write_settings([("acme/hero", None)], None)
        remote = FakeResponse(b" " * (4 * 1024 * 1024 + 1))
        with patch("agy_magpie.catalog.urlopen", return_value=remote):
            with self.assertRaises(CatalogError) as failure:
                load_catalog("https://gateway.example", "test-token", self.settings_file)
        self.assertEqual(failure.exception.code, "gateway_catalog_too_large")

    def test_rejects_duplicate_model_ids(self) -> None:
        self.write_settings([("acme/hero", None)], None)
        remote = response([{"id": "acme/hero"}, {"id": "acme/hero"}])
        with patch("agy_magpie.catalog.urlopen", return_value=remote):
            with self.assertRaises(CatalogError) as failure:
                load_catalog("https://gateway.example", "test-token", self.settings_file)
        self.assertEqual(failure.exception.code, "gateway_invalid_payload")
        self.assertEqual(failure.exception.field, "duplicate id acme/hero")

    def test_rejects_invalid_gateway_urls_before_connecting(self) -> None:
        self.write_settings([("acme/hero", None)], None)
        with patch("agy_magpie.catalog.urlopen") as opened:
            for url in ("ftp://gateway.example", "https:///base", "https://gateway.example:0",
                        "https://[invalid", "https://u:p@gateway.example", "https://gateway.example?x=1",
                        "https://gateway.example#", "https://gateway.example:65536"):
                with self.subTest(url=url):
                    with self.assertRaises(CatalogError) as failure:
                        load_catalog(url, "test-token", self.settings_file)
                    self.assertEqual(failure.exception.code, "gateway_invalid_url")
            opened.assert_not_called()


if __name__ == "__main__":
    unittest.main()
