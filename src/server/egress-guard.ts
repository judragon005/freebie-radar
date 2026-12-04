import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { config } from "./config.ts";

export class EgressGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EgressGuardError";
  }
}

export type DnsLookupFn = typeof lookup;

export type ResolvedAddress = { address: string; family: number };

export type PrivateEgressRule = {
  host: string;
  port: number | null;
};

export type EgressPolicy = {
  /** 允许直连的私网 host / host:port 列表（默认读取环境变量 PRIVATE_EGRESS_HOSTS） */
  allowPrivateHosts?: readonly string[];
  /** 仅对特定通道隐式信任的完整源 URL（如 COOKIE_RUNNER_URL） */
  trustedUrls?: readonly string[];
  /** 是否要求目标必须命中 allowPrivateHosts 或 trustedUrls（如 Cookie 执行器端点） */
  requireAllowlist?: boolean;
  /** 向后兼容开关（仅 selfhost Webhook 传 true）；绝不豁免云端元数据硬封锁 */
  allowPrivate?: boolean;
  /** 是否拒绝 URL 片段（#fragment） */
  rejectFragment?: boolean;
  /** 最大 URL 长度限制（可选） */
  maxUrlLength?: number;
  /** 最大手动重定向跳数（默认 5；0 表示禁止重定向） */
  maxRedirects?: number;
  /** 可注入 DNS 解析器（用于确定性测试） */
  resolver?: DnsLookupFn;
};

export type ValidatedEgressUrl = {
  url: URL;
  hostname: string;
  port: number;
  allowlisted: boolean;
};

export type ResolvedEgressTarget = ValidatedEgressUrl & {
  address: string;
  family: 4 | 6;
  /** 命中 PRIVATE_EGRESS_HOSTS 或 trustedUrls 时自动绕过 HTTP(S)_PROXY 直连 */
  bypassProxy: boolean;
};

const cloudMetadata = new BlockList();
cloudMetadata.addAddress("169.254.169.254", "ipv4");
cloudMetadata.addAddress("fd00:ec2::254", "ipv6");
cloudMetadata.addAddress("::ffff:169.254.169.254", "ipv6");
cloudMetadata.addAddress("::169.254.169.254", "ipv6");
cloudMetadata.addAddress("64:ff9b::169.254.169.254", "ipv6");

const CLOUD_METADATA_HOSTS = new Set(["metadata.google.internal", "metadata.goog"]);

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) blocked.addSubnet(network, prefix, "ipv4");

const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [network, prefix] of [
  ["2001::", 32], ["2001:10::", 28], ["2001:db8::", 32], ["2002::", 16],
] as const) blocked.addSubnet(network, prefix, "ipv6");

function stripIpFormatting(raw: string): string {
  return raw.trim().replace(/^\[|\]$/g, "").replace(/%.*$/, "").toLowerCase();
}

function normalizeHost(raw: string): string {
  const cleaned = raw.trim().replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!cleaned) return "";
  if (isIP(cleaned) === 6) {
    try {
      return new URL(`http://[${cleaned}]/`).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    } catch {
      return cleaned;
    }
  }
  return cleaned;
}

function effectivePortOf(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

/** 永久硬封锁云端元数据端点（AWS/GCP/Azure IMDS 等），任何白名单或模式均不可覆盖。 */
export function isCloudMetadataAddress(address: string): boolean {
  const ip = stripIpFormatting(address);
  const family = isIP(ip);
  if (family === 4) return cloudMetadata.check(ip, "ipv4");
  if (family === 6) return cloudMetadata.check(ip, "ipv6");
  return false;
}

/** 单一权威公网地址判断：私网、回环、链路本地、文档段、组播与保留段一律返回 false。 */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6) return globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
  return false;
}

function parsePort(raw: string): number | null {
  if (!/^\d{1,5}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

/** 解析 PRIVATE_EGRESS_HOSTS（逗号/数组形式），仅接受精确 `host` 或 `host:port`，拒绝通配符与路径。 */
export function parsePrivateEgressHosts(entries: readonly string[]): PrivateEgressRule[] {
  const rules: PrivateEgressRule[] = [];
  for (const item of entries) {
    const raw = item.trim();
    if (!raw || /[*?#/\\@\s]/.test(raw)) continue;

    let hostPart = "";
    let port: number | null = null;

    if (raw.startsWith("[")) {
      const close = raw.indexOf("]");
      if (close <= 1) continue;
      hostPart = raw.slice(1, close);
      const rest = raw.slice(close + 1);
      if (rest) {
        if (!rest.startsWith(":")) continue;
        port = parsePort(rest.slice(1));
        if (port === null) continue;
      }
    } else if (isIP(raw) === 6) {
      hostPart = raw;
    } else {
      const firstColon = raw.indexOf(":");
      const lastColon = raw.lastIndexOf(":");
      if (firstColon !== -1 && firstColon === lastColon) {
        hostPart = raw.slice(0, firstColon);
        port = parsePort(raw.slice(firstColon + 1));
        if (port === null) continue;
      } else if (firstColon === -1) {
        hostPart = raw;
      } else {
        continue;
      }
    }

    const host = normalizeHost(hostPart);
    if (!host) continue;
    rules.push({ host, port });
  }
  return rules;
}

function matchesTrustedUrl(url: URL, hostname: string, port: number, trustedUrls: readonly string[]): boolean {
  for (const raw of trustedUrls) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const trusted = new URL(trimmed);
      if (trusted.protocol !== "http:" && trusted.protocol !== "https:") continue;
      const trustedHost = normalizeHost(trusted.hostname);
      const trustedPort = effectivePortOf(trusted);
      if (trusted.protocol === url.protocol && trustedHost === hostname && trustedPort === port) {
        return true;
      }
    } catch {
      /* 忽略非法配置 */
    }
  }
  return false;
}

function isAllowlistedTarget(url: URL, hostname: string, port: number, policy: EgressPolicy): boolean {
  if (policy.trustedUrls?.length && matchesTrustedUrl(url, hostname, port, policy.trustedUrls)) {
    return true;
  }
  const hostEntries = policy.allowPrivateHosts ?? config.privateEgressHosts;
  const rules = parsePrivateEgressHosts(hostEntries);
  return rules.some((r) => r.host === hostname && (r.port === null || r.port === port));
}

export function validateEgressUrl(raw: string, policy: EgressPolicy = {}): ValidatedEgressUrl {
  const maxLen = policy.maxUrlLength;
  if (maxLen && raw.length > maxLen) {
    throw new EgressGuardError("请求地址超出长度限制");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new EgressGuardError("请求地址无效");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    (policy.rejectFragment && url.hash)
  ) {
    throw new EgressGuardError("请求地址必须是无用户名、密码或非法片段的 HTTP(S) 地址");
  }

  const hostname = normalizeHost(url.hostname);
  if (!hostname) throw new EgressGuardError("请求地址缺少主机名");
  // 去掉域名尾点，避免 target.url 保留尾点导致 curl --resolve 与请求主机名失配而绕过 DNS Pinning
  if (isIP(hostname) === 0 && url.hostname.endsWith(".")) {
    url.hostname = hostname;
  }
  const port = effectivePortOf(url);

  // 云端元数据硬封锁：最高优先级，无视任何模式、白名单或向后兼容开关
  if (CLOUD_METADATA_HOSTS.has(hostname) || isCloudMetadataAddress(hostname)) {
    throw new EgressGuardError("禁止访问云端元数据地址");
  }

  const allowlisted = isAllowlistedTarget(url, hostname, port, policy);
  if (policy.requireAllowlist && !allowlisted) {
    throw new EgressGuardError("目标地址不在受信任的出口白名单中");
  }

  const privatePermitted = allowlisted || Boolean(policy.allowPrivate);
  if (
    !privatePermitted &&
    (hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") ||
      (isIP(hostname) !== 0 && !isPublicAddress(hostname)))
  ) {
    throw new EgressGuardError("不允许访问本机、内网或保留地址");
  }

  return { url, hostname, port, allowlisted };
}

function abortReasonError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  if (typeof signal.reason === "string" && signal.reason) return new Error(signal.reason);
  return new Error("DNS 解析已中止");
}

async function lookupWithSignal(
  hostname: string,
  resolver: DnsLookupFn,
  signal?: AbortSignal,
): Promise<ResolvedAddress[]> {
  if (signal?.aborted) throw abortReasonError(signal);
  const ipFamily = isIP(hostname);
  if (ipFamily !== 0) {
    return [{ address: hostname, family: ipFamily }];
  }
  const pending = resolver(hostname, { all: true, verbatim: true });
  if (!signal) return pending;
  let onAbort: (() => void) | null = null;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(abortReasonError(signal));
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    pending.catch(() => {});
  }
}

export async function resolveEgressTarget(
  raw: string | URL,
  policy: EgressPolicy = {},
  signal?: AbortSignal,
): Promise<ResolvedEgressTarget> {
  const validated = validateEgressUrl(typeof raw === "string" ? raw : raw.toString(), policy);
  const resolver = policy.resolver ?? lookup;
  const addresses = await lookupWithSignal(validated.hostname, resolver, signal);
  if (!addresses.length) {
    throw new EgressGuardError("域名无法解析");
  }

  // 所有 DNS 记录都必须先过云端元数据硬封锁，绝不可被白名单或 allowPrivate 豁免
  if (addresses.some((a) => isCloudMetadataAddress(a.address))) {
    throw new EgressGuardError("目标域名解析到了禁止访问的云端元数据地址");
  }

  const privatePermitted = validated.allowlisted || Boolean(policy.allowPrivate);
  if (!privatePermitted && addresses.some((a) => !isPublicAddress(a.address))) {
    throw new EgressGuardError("目标域名解析到了内网或保留地址");
  }

  const picked = addresses[0]!;
  return {
    ...validated,
    address: picked.address,
    family: picked.family === 6 ? 6 : 4,
    bypassProxy: validated.allowlisted,
  };
}

/** Cookie 执行器专用出口策略：仅隐式信任服务器环境变量 COOKIE_RUNNER_URL 或 PRIVATE_EGRESS_HOSTS。 */
export function cookieRunnerEgressPolicy(): EgressPolicy {
  return {
    allowPrivateHosts: config.privateEgressHosts,
    trustedUrls: config.cookieRunnerUrl ? [config.cookieRunnerUrl] : [],
    requireAllowlist: true,
    rejectFragment: true,
    maxRedirects: 0,
  };
}
