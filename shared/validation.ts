export type ValidationErrorCode =
  | "gateway_empty"
  | "gateway_scheme"
  | "gateway_credentials"
  | "gateway_query_or_fragment"
  | "gateway_host_or_port"
  | "app_data_dir_invalid"
  | "timeout_invalid"
  | "heartbeat_invalid"
  | "refresh_interval_invalid";

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ValidationErrorCode; message: string };

const HTTP_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;
const FORBIDDEN_URL_CHAR_RE = /[\s\u0000-\u001f\u007f\\]/;
const IPV6_AUTHORITY_RE = /^\[([0-9a-fA-F:.]+)\](?::(\d*))?$/;
const HOST_AUTHORITY_RE = /^([^:/?#[\]<>"{}|^`',;()\\~!$&=*+%]+)(?::(\d*))?$/;
const IPV4_PART_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const HEX_GROUP_RE = /^[0-9a-fA-F]{1,4}$/;

function isValidIpv6Literal(host: string): boolean {
  if (!host.includes(":")) return false;
  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) return false;

  const parseGroups = (segment: string, allowIpv4Tail: boolean): number | null => {
    if (!segment) return 0;
    const parts = segment.split(":");
    let count = 0;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      if (!part) return null;
      if (part.includes(".")) {
        if (!allowIpv4Tail || i !== parts.length - 1) return null;
        const octets = part.split(".");
        if (octets.length !== 4 || !octets.every((octet) => IPV4_PART_RE.test(octet))) {
          return null;
        }
        count += 2;
      } else if (HEX_GROUP_RE.test(part)) {
        count += 1;
      } else {
        return null;
      }
    }
    return count;
  };

  if (doubleColonParts.length === 1) {
    return parseGroups(doubleColonParts[0]!, true) === 8;
  }
  const head = parseGroups(doubleColonParts[0]!, false);
  const tail = parseGroups(doubleColonParts[1]!, true);
  return head !== null && tail !== null && head + tail < 8;
}

function isValidHostname(host: string): boolean {
  if (!host || host === "." || host.startsWith(".") || host.includes("..")) {
    return false;
  }
  return true;
}

function parsePort(portText: string | undefined): boolean {
  if (portText === undefined) return true;
  if (portText.length === 0 || !/^\d+$/.test(portText)) return false;
  const port = Number(portText);
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

/**
 * Validates and normalizes the Magpie gateway base URL across client (React Native/Web)
 * and server (Node) without relying on platform-specific URL parser quirks.
 * Aligns with `adapter/agy_magpie/config.py` rules (including rejecting port 0).
 */
export function validateGatewayUrl(raw: string): ValidationResult<string> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: "gateway_empty",
      message: "请填写 Magpie 网关地址",
    };
  }
  if (FORBIDDEN_URL_CHAR_RE.test(trimmed)) {
    return {
      ok: false,
      code: "gateway_host_or_port",
      message: "网关地址不能包含空格、反斜杠或控制字符",
    };
  }
  const schemeMatch = HTTP_SCHEME_RE.exec(trimmed);
  if (!schemeMatch) {
    return {
      ok: false,
      code: "gateway_scheme",
      message: "网关地址必须以 http:// 或 https:// 开头",
    };
  }
  const scheme = schemeMatch[1]!.toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    return {
      ok: false,
      code: "gateway_scheme",
      message: "网关地址仅支持 http 或 https 协议",
    };
  }

  const afterScheme = trimmed.slice(schemeMatch[0].length);
  if (afterScheme.includes("?") || afterScheme.includes("#")) {
    return {
      ok: false,
      code: "gateway_query_or_fragment",
      message: "网关地址不能包含查询参数（?）或锚点（#）",
    };
  }

  const slashIndex = afterScheme.indexOf("/");
  const authority = slashIndex === -1 ? afterScheme : afterScheme.slice(0, slashIndex);
  const pathPart = slashIndex === -1 ? "" : afterScheme.slice(slashIndex);

  if (authority.includes("@")) {
    return {
      ok: false,
      code: "gateway_credentials",
      message: "网关地址中不能内嵌用户名或密码",
    };
  }

  let validAuthority = false;
  if (authority.startsWith("[")) {
    const match = IPV6_AUTHORITY_RE.exec(authority);
    validAuthority = Boolean(match && isValidIpv6Literal(match[1]!) && parsePort(match[2]));
  } else {
    const match = HOST_AUTHORITY_RE.exec(authority);
    validAuthority = Boolean(match && isValidHostname(match[1]!) && parsePort(match[2]));
  }

  if (!validAuthority) {
    return {
      ok: false,
      code: "gateway_host_or_port",
      message: "网关地址的主机名或端口无效（端口范围 1-65535）",
    };
  }

  const normalizedPath = pathPart.replace(/\/+$/, "");
  return {
    ok: true,
    value: `${scheme}://${authority}${normalizedPath}`,
  };
}

/** Validates `appDataDir`: must be a single directory name with no path separators or traversal. */
export function validateAppDataDir(raw: string): ValidationResult<string> {
  const value = raw.trim() || "antigravity-acp";
  if (
    value.length > 256 ||
    value.includes("/") ||
    value.includes("\\") ||
    value === "." ||
    value === ".."
  ) {
    return {
      ok: false,
      code: "app_data_dir_invalid",
      message: "appDataDir 必须是单个目录名，不能包含路径分隔符或 . / ..",
    };
  }
  return { ok: true, value };
}

export function parseBoundedNumber(
  raw: string,
  options: {
    min: number;
    max: number;
    integer?: boolean;
    code: ValidationErrorCode;
    message: string;
  },
): ValidationResult<number> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, code: options.code, message: options.message };
  }
  const value = Number(trimmed);
  if (
    !Number.isFinite(value) ||
    value < options.min ||
    value > options.max ||
    (options.integer && !Number.isInteger(value))
  ) {
    return { ok: false, code: options.code, message: options.message };
  }
  return { ok: true, value };
}
