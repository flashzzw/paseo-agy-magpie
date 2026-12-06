"""Load the host adapter configuration and its gateway key."""

import ipaddress
import json
import math
import re
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit


def normalize_gateway_url(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError('gatewayUrl must be an HTTP(S) base URL')
    value = value.strip()
    try:
        parsed = urlsplit(value)
        port = parsed.port
    except ValueError:
        raise ValueError('gatewayUrl has an invalid hostname or port') from None
    hostname = parsed.hostname
    if (parsed.scheme not in ('http', 'https') or not hostname or parsed.username is not None
            or '?' in value or '#' in value or port == 0):
        raise ValueError('gatewayUrl must be an HTTP(S) base URL without credentials, query or fragment')
    if (re.search(r'[\s\x00-\x1f\x7f\\]', value)
            or not re.fullmatch(r'(?:\[[0-9a-fA-F:.]+\]|[^:\[\]]+)(?::[0-9]+)?', parsed.netloc)):
        raise ValueError('gatewayUrl has an invalid hostname or port')
    if parsed.netloc.startswith('['):
        try:
            ipaddress.IPv6Address(hostname)
        except ValueError:
            raise ValueError('gatewayUrl has an invalid hostname or port') from None
    elif hostname.startswith('.') or '..' in hostname or re.search(r'''[<>"{}|^`',;()\\~!$&=*+%]''', hostname):
        raise ValueError('gatewayUrl has an invalid hostname or port')
    return urlunsplit((parsed.scheme, parsed.netloc, parsed.path.rstrip('/'), '', ''))


@dataclass(frozen=True)
class Config:
    gateway_url: str
    key_file: Path
    settings_file: Path
    agy_binary: str
    profile_dir: Path | None
    app_data_dir: str
    timeout: float
    heartbeat: float

    @classmethod
    def load(cls, file):
        try:
            options = json.loads(file.read_text(encoding='utf-8-sig'))
        except (OSError, ValueError):
            raise ValueError('cannot read adapter configuration') from None
        if not isinstance(options, dict):
            raise ValueError('adapter configuration must be a JSON object')

        def path(key, required=True):
            value = options.get(key)
            if value is None and not required:
                return None
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f'{key} must be a path')
            return file.parent / Path(value).expanduser()

        def seconds(key, default):
            value = options.get(key, default)
            try:
                if type(value) in (float, int) and value > 0 and math.isfinite(value):
                    return value
            except OverflowError:
                pass
            raise ValueError(f'{key} must be positive and finite')

        gateway = normalize_gateway_url(options.get('gatewayUrl'))
        app_data = options.get('appDataDir', 'antigravity-acp')
        if not isinstance(app_data, str) or app_data in ('', '.', '..') or '/' in app_data or '\\' in app_data:
            raise ValueError('appDataDir must be one directory name')
        return cls(gateway, path('keyFile'), path('settingsFile'), str(path('agyBinary')),
                   path('profileDir', required=False), app_data, seconds('upstreamTimeoutSeconds', 300),
                   seconds('heartbeatSeconds', 10))

    def read_token(self):
        try:
            token = self.key_file.read_text(encoding='utf-8-sig').strip()
        except (OSError, UnicodeError):
            raise ValueError('cannot read the Magpie gateway key file') from None
        if not token or not token.isascii() or not token.isprintable() or any(c.isspace() for c in token):
            raise ValueError('the Magpie gateway key file must contain one printable token')
        return token
