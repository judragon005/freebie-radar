import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { config, isPublicSite } from "./config.ts";
import {
  isPublicAddress,
  resolveEgressTarget,
  validateEgressUrl,
  type EgressPolicy,
  type ResolvedAddress,
} from "./egress-guard.ts";

export { isPublicAddress, type ResolvedAddress };

function webhookPolicy(allowPrivate: boolean, resolver = lookup): EgressPolicy {
  return {
    allowPrivate,
    // 公开多用户站严禁将站长侧 PRIVATE_EGRESS_HOSTS 透传给普通用户的个人 Webhook（防跨租户 SSRF）
    allowPrivateHosts: isPublicSite ? [] : config.privateEgressHosts,
    rejectFragment: true,
    maxUrlLength: 500,
    maxRedirects: 0,
    resolver,
  };
}

export function validateWebhookUrl(raw: string, allowPrivate = !isPublicSite && config.webhookAllowPrivate): URL {
  return validateEgressUrl(raw, webhookPolicy(allowPrivate)).url;
}

export async function resolveWebhookTarget(
  url: URL,
  resolver = lookup,
  allowPrivate = !isPublicSite && config.webhookAllowPrivate,
): Promise<ResolvedAddress> {
  const target = await resolveEgressTarget(url, webhookPolicy(allowPrivate, resolver));
  return { address: target.address, family: target.family };
}

/** DNS validated once, then pinned in the actual socket lookup; redirects are never followed. */
export async function postWebhook(urlString: string, text: string, secret = "", resolver = lookup): Promise<void> {
  const allowPrivate = !isPublicSite && config.webhookAllowPrivate;
  const policy = webhookPolicy(allowPrivate, resolver);
  const url = validateEgressUrl(urlString, policy).url;
  const signal = AbortSignal.timeout(15_000);
  const target = await resolveEgressTarget(url, policy, signal);
  await new Promise<void>((resolve, reject) => {
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request(url, {
      method: "POST",
      agent: false,
      signal,
      headers: { "content-type": "application/json", ...(secret ? { "x-radar-secret": secret } : {}) },
      lookup: (_hostname, options, callback) => {
        if (options.all) {
          (callback as unknown as (err: null, addresses: ResolvedAddress[]) => void)(null, [{ address: target.address, family: target.family }]);
        } else callback(null, target.address, target.family);
      },
    }, (res) => {
      const status = res.statusCode ?? 0;
      res.destroy();
      if (status >= 200 && status < 300) resolve();
      else reject(new Error(status >= 300 && status < 400 ? "Webhook 不允许重定向，请填写最终地址" : `Webhook 返回 ${status}`));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ source: "freebie-radar", text, sentAt: new Date().toISOString() }));
  });
}
