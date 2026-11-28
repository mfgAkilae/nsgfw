import { setTimeout as sleep } from "node:timers/promises";
import {
  createDefaultHttpClient,
  createPipelineRequest,
} from "@azure/core-rest-pipeline";
import type { TokenCredential } from "@azure/identity";
import type { AzureReadBudget } from "@nsgfw/model/inventory";
import { arm, armPipeline, azureRead, record, retryDelay } from "./read.js";
import { isDeepStrictEqual } from "node:util";

import {
  armWriteTimeoutMs,
  type ArmTarget,
  type ArmBaseline,
} from "@nsgfw/model/environments";

type Document = Record<string, unknown>;
const markers = ["nsgfw-managed-by", "nsgfw-zone", "nsgfw-version"];
const key = (value: unknown) =>
  typeof value === "string" ? value.toLowerCase() : value;
function normalizeRules(value: unknown) {
  if (!Array.isArray(value)) throw new Error("Invalid ARM security rules.");
  return value
    .map((item: unknown) => {
      const rule = record(item),
        properties = { ...record(rule.properties) };
      delete properties.provisioningState;
      for (const [name, entry] of Object.entries(properties)) {
        if (Array.isArray(entry)) {
          if (!entry.length) Reflect.deleteProperty(properties, name);
          else
            properties[name] = entry
              .map((v: unknown) =>
                typeof v === "object" ? key(record(v).id) : key(v),
              )
              .sort();
        } else if (entry == null || entry === "")
          Reflect.deleteProperty(properties, name);
        else if (name !== "description") properties[name] = key(entry);
      }
      return { name: String(rule.name).toLowerCase(), properties };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
export function armMatches(
  resource: Document | null,
  target: ArmBaseline | null,
) {
  if (!resource || !target) return resource === target;
  const props = record(resource.properties);
  if (target.kind === "subnet")
    return (
      key(
        props.networkSecurityGroup == null
          ? null
          : record(props.networkSecurityGroup).id,
      ) === key(target.nsgId)
    );
  const tags = Object.fromEntries(
    Object.entries(record(resource.tags ?? {})).map(([name, value]) => [
      name.toLowerCase(),
      value,
    ]),
  );
  const rulesMatch = isDeepStrictEqual(
    normalizeRules(props.securityRules),
    normalizeRules(target.rules),
  );
  if (target.kind === "adoptedNsg")
    return rulesMatch && markers.every((name) => !Object.hasOwn(tags, name));
  return (
    rulesMatch &&
    markers.every((name) => tags[name] === target.tags[name]) &&
    typeof resource.location === "string" &&
    (target.location === null ||
      key(resource.location) === key(target.location)) &&
    (props.flushConnection ?? false) === target.flushConnection
  );
}

function payload(live: Document | null, target: ArmTarget) {
  const properties = { ...(live ? record(live.properties) : {}) };
  for (const name of ["provisioningState", "resourceGuid"])
    Reflect.deleteProperty(properties, name);
  if (target.kind === "subnet") {
    if (!live) throw new Error("Missing subnet.");
    for (const name of [
      "ipConfigurations",
      "privateEndpoints",
      "resourceNavigationLinks",
      "serviceAssociationLinks",
      "ipConfigurationProfiles",
      "purpose",
    ])
      Reflect.deleteProperty(properties, name);
    properties.networkSecurityGroup = target.nsgId && { id: target.nsgId };
    return { properties };
  }
  for (const name of [
    "subnets",
    "networkInterfaces",
    "defaultSecurityRules",
    "flowLogs",
  ])
    Reflect.deleteProperty(properties, name);
  return {
    ...(live?.extendedLocation != null && {
      extendedLocation: live.extendedLocation,
    }),
    location: target.location ?? live?.location,
    tags: {
      ...Object.fromEntries(
        Object.entries(record(live?.tags ?? {})).filter(
          ([name]) => !markers.includes(name.toLowerCase()),
        ),
      ),
      ...target.tags,
    },
    properties: {
      ...properties,
      securityRules: target.rules,
      flushConnection: target.flushConnection,
    },
  };
}

// Retain the ARM error code for the operator without storing a provider
// message that can contain request contents or unrelated resource details.
function errorCode(body: string | null | undefined) {
  try {
    const code: unknown = record(record(JSON.parse(body ?? "")).error).code;
    if (
      typeof code === "string" &&
      /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(code)
    )
      return code;
  } catch {
    /* Some ARM gateways return an empty or non-JSON error. */
  }
}

export class ArmFailure extends Error {
  constructor(
    message: string,
    readonly retryMs?: number,
    readonly writeRejected = false,
    readonly writeCooldownMs?: number,
  ) {
    super(message);
  }
}

export function usableEtag(token: unknown): token is string {
  return typeof token === "string" && /^(?:W\/)?"[!#-~]+"$/.test(token);
}

export function deploymentArm(
  credential: TokenCredential,
  budget: AzureReadBudget,
  transport = createDefaultHttpClient(),
) {
  const pipeline = armPipeline(credential);
  const read = azureRead(credential, budget, transport);
  function resourceUrl(id: string) {
    if (
      !/^\/subscriptions\/[a-f\d-]{36}\/resourceGroups\/[\p{L}\p{N}_.()-]+\/providers\/Microsoft\.Network\/(?:networkSecurityGroups\/[\w.-]+|virtualNetworks\/[\w.-]+\/subnets\/[\w.-]+)$/iu.test(
        id,
      ) ||
      id.split("/").some((p) => p === "." || p === "..")
    )
      throw new Error("Invalid network resource ID.");
    return new URL(arm + id + "?api-version=2026-01-01");
  }
  async function request(
    url: URL,
    method: "GET" | "PUT" | "DELETE",
    body?: object,
    etag?: string,
    create = false,
    dispatchDeadline?: number,
  ) {
    if (url.origin !== arm || url.username || url.password || url.hash)
      throw new Error("Invalid ARM operation URL.");
    const req = createPipelineRequest({
      url: url.href,
      method,
      ...(body && { body: JSON.stringify(body) }),
    });
    if (body) req.headers.set("Content-Type", "application/json");
    if (etag) req.headers.set("If-Match", etag);
    else if (create) req.headers.set("If-None-Match", "*");
    async function send() {
      req.abortSignal = AbortSignal.timeout(15000);
      let dispatched = false;
      const deadline =
        dispatchDeadline ?? performance.now() + armWriteTimeoutMs;
      const response = await pipeline.sendRequest(
        method === "GET"
          ? transport
          : {
              sendRequest(request) {
                // A credential challenge can ask the SDK to send again.
                if (dispatched)
                  throw new ArmFailure(
                    "ARM write requires a fresh permit.",
                    250,
                  );
                // Authentication may block after the lease check. A paused holder
                // cannot dispatch an old permit after takeover's timeout allowance.
                const remaining = Math.ceil(deadline - performance.now());
                if (remaining <= 0)
                  throw new ArmFailure(
                    "ARM dispatch permit expired.",
                    250,
                    true,
                  );
                request.abortSignal = AbortSignal.timeout(remaining);
                dispatched = true;
                return transport.sendRequest(request);
              },
            },
        req,
      );
      const delay = retryDelay(response.headers.get("retry-after"), 0);
      return {
        value: { response, delay },
        cooldownMs: response.status === 429 ? delay : 0,
      };
    }
    const sendWithBudget = () =>
      budget.run(
        "arm:" + (url.pathname.split("/")[2]?.toLowerCase() ?? "management"),
        send,
      );
    let { response, delay } =
      method === "GET" ? await sendWithBudget() : (await send()).value;
    // Writes return to the durable worker for a fresh GET and another permit.
    // A read may retry in place once the provider's cooldown has elapsed.
    for (
      let attempt = 0;
      method === "GET" &&
      response.status === 429 &&
      delay <= 15000 &&
      attempt < 2;
      attempt++
    ) {
      await sleep(delay);
      ({ response, delay } = await sendWithBudget());
    }
    if (
      response.status !== 404 &&
      (response.status < 200 || response.status >= 300)
    ) {
      const transient =
        response.status === 429 ||
        response.status >= 500 ||
        (response.status === 409 &&
          response.bodyAsText?.includes("AnotherOperationInProgress"));
      const code = errorCode(response.bodyAsText);
      throw new ArmFailure(
        "ARM HTTP " + String(response.status) + (code ? " " + code : ""),
        transient ? delay : undefined,
        method !== "GET" &&
          response.status >= 400 &&
          response.status < 500 &&
          response.status !== 408,
        method !== "GET" && response.status === 429 ? delay : undefined,
      );
    }
    return { response, delay };
  }
  return {
    async nsgUsage(subscription: string, region: string) {
      if (
        !/^[a-f0-9-]{36}$/i.test(subscription) ||
        !/^[a-z0-9]+$/i.test(region)
      )
        throw new Error("Invalid ARM quota scope.");
      const path =
        "/subscriptions/" +
        subscription +
        "/providers/Microsoft.Network/locations/" +
        region +
        "/usages";
      let next = new URL(path + "?api-version=2026-01-01", arm);
      const seen = new Set<string>();
      for (;;) {
        if (
          next.origin !== arm ||
          next.pathname.toLowerCase() !== path.toLowerCase() ||
          seen.has(next.href) ||
          seen.size >= 100
        )
          throw new Error("Invalid ARM usage continuation.");
        seen.add(next.href);
        const page = await read(next);
        if (!Array.isArray(page.value))
          throw new Error("Invalid ARM usage list.");
        for (const item of page.value) {
          const row = record(item);
          if (key(record(row.name).value) !== "networksecuritygroups") continue;
          const { currentValue, limit } = row;
          if (
            typeof currentValue !== "number" ||
            !Number.isSafeInteger(currentValue) ||
            currentValue < 0 ||
            typeof limit !== "number" ||
            !Number.isSafeInteger(limit) ||
            limit < 0
          )
            throw new Error("Invalid NSG usage.");
          return { currentValue, limit };
        }
        if (typeof page.nextLink !== "string" || !page.nextLink)
          throw new Error("Missing NSG usage.");
        next = new URL(page.nextLink, arm);
      }
    },
    async get(id: string) {
      const { response } = await request(resourceUrl(id), "GET");
      if (response.status === 404) return null;
      if (response.status !== 200)
        throw new ArmFailure("Incomplete ARM resource read.", 1000);
      const doc = record(JSON.parse(response.bodyAsText ?? "null"));
      if (key(doc.id) !== key(id)) throw new Error("Unexpected ARM resource.");
      return {
        ...doc,
        etag: response.headers.get("etag") ?? doc.etag,
      } as Document;
    },
    async write(
      id: string,
      live: Document | null,
      target: ArmTarget | null,
      dispatchDeadline?: number,
    ) {
      if (live && !usableEtag(live.etag))
        throw new ArmFailure("Missing or invalid ARM resource ETag.");
      if (!live && target?.kind !== "nsg")
        throw new ArmFailure("Missing ARM resource for conditional write.");
      const { response, delay } = await request(
        resourceUrl(id),
        target ? "PUT" : "DELETE",
        target ? payload(live, target) : undefined,
        typeof live?.etag === "string" ? live.etag : undefined,
        !live && !!target,
        dispatchDeadline,
      );
      if (response.status === 404 && target)
        throw new ArmFailure("ARM resource missing.", undefined, true);
      const operation =
        response.headers.get("azure-asyncoperation") ??
        response.headers.get("location");
      return {
        operation: operation ?? null,
        delay: response.headers.get("retry-after") ? delay : 0,
      };
    },
    async poll(operation: string) {
      const { response, delay } = await request(new URL(operation, arm), "GET");
      if (response.status === 404) return { done: true, delay: 0 }; // expired monitor: verify the resource
      const doc = response.bodyAsText
        ? record(JSON.parse(response.bodyAsText))
        : {};
      const status = key(
        doc.status ??
          (doc.properties && record(doc.properties).provisioningState),
      );
      if (status === "failed" || status === "canceled")
        return {
          done: true,
          terminal: true,
          failed: true,
          delay: 0,
          reason: errorCode(response.bodyAsText),
        };
      return {
        done: status === "succeeded" || (!status && response.status !== 202),
        terminal: status === "succeeded",
        delay,
      };
    },
  };
}
