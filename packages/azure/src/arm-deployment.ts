import { setTimeout as sleep } from "node:timers/promises";
import {
  createDefaultHttpClient,
  createPipelineRequest,
} from "@azure/core-rest-pipeline";
import type { TokenCredential } from "@azure/identity";
import {
  AzureReadDeferred,
  type AzureReadBudget,
} from "@nsgfw/model/inventory";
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
      return {
        name: String(rule.name).toLowerCase(),
        properties: Object.fromEntries(
          Object.keys(properties)
            .sort()
            .map((name) => [name, properties[name]]),
        ),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
function associationsMatch(
  actual: unknown,
  expected: readonly string[] | undefined,
) {
  if (!expected) return true; // Pre-Import checkpoints have no association snapshot.
  const refs = actual ?? [];
  return (
    Array.isArray(refs) &&
    isDeepStrictEqual(
      refs.map((r: unknown) => key(record(r).id)).sort(),
      expected.map((id) => id.toLowerCase()).sort(),
    )
  );
}
function subnetAssociation(props: Document) {
  const id =
    props.networkSecurityGroup == null
      ? null
      : record(props.networkSecurityGroup).id;
  return id === null || typeof id === "string" ? key(id) : undefined;
}
function markerTags(resource: Document) {
  return Object.fromEntries(
    Object.entries(record(resource.tags ?? {})).flatMap(([name, value]) =>
      markers.includes(name.toLowerCase()) ? [[name.toLowerCase(), value]] : [],
    ),
  );
}

function isIpv4(config: Document) {
  const p = record(config.properties ?? {});
  return p.privateIPAddressVersion === undefined
    ? !(
        typeof p.privateIPAddress === "string" &&
        p.privateIPAddress.includes(":")
      )
    : key(p.privateIPAddressVersion) === "ipv4";
}
function ipConfigurations(props: Document) {
  const configs = props.ipConfigurations;
  if (!Array.isArray(configs) || !configs.length)
    throw new Error("Missing network interface IP configurations.");
  return configs.map(record);
}
function configAsgs(config: Document) {
  const refs = record(config.properties ?? {}).applicationSecurityGroups ?? [];
  if (!Array.isArray(refs)) throw new Error("Invalid ASG references.");
  return refs.map((r: unknown) => String(key(record(r).id)));
}
function managedMembership(
  config: Document,
  target: Extract<ArmTarget, { kind: "nic" }>,
) {
  const managed = new Set(target.managed.map((id) => id.toLowerCase()));
  return configAsgs(config)
    .filter((id) => managed.has(id))
    .sort();
}
function nicManaged(target: Extract<ArmTarget, { kind: "nic" }>) {
  return new Set(
    [
      ...target.managed,
      ...target.asgs,
      ...(target.ipv6 ?? []),
      ...(target.partial ?? []),
    ].map((id) => id.toLowerCase()),
  );
}
/** One difference per Managed ASG, so Drift names the network interface and
 * the ASG. "partial" marks an ASG on only some IPv4 IP configurations. A
 * Managed ASG on an IPv6 IP configuration is a difference of its own (ADR
 * 0006). */
function memberDifferences(
  resource: Document,
  target: Extract<ArmTarget, { kind: "nic" }>,
) {
  const asgs = new Set(target.asgs.map((id) => id.toLowerCase()));
  const partial = new Set((target.partial ?? []).map((id) => id.toLowerCase()));
  const expected = (asg: string) =>
    partial.has(asg) ? ("partial" as const) : asgs.has(asg);
  const all = ipConfigurations(record(resource.properties));
  const configs = all
    .filter(isIpv4)
    .map((config) => new Set(managedMembership(config, target)));
  const managed = [...nicManaged(target)].sort();
  const ipv6 = new Set((target.ipv6 ?? []).map((id) => id.toLowerCase()));
  const held6 = new Set(
    all.filter((config) => !isIpv4(config)).flatMap(configAsgs),
  );
  return [
    ...managed.flatMap((asg) => {
      if (!configs.length) return [];
      const held = configs.filter((c) => c.has(asg)).length;
      const actual =
        held === configs.length ? true : held === 0 ? false : "partial";
      return actual === expected(asg)
        ? []
        : [
            {
              field: "applicationSecurityGroups/" + asg,
              deployed: JSON.stringify(expected(asg)),
              azure: JSON.stringify(actual),
            },
          ];
    }),
    ...managed.flatMap((asg) =>
      held6.has(asg) === ipv6.has(asg)
        ? []
        : [
            {
              field: "ipv6ApplicationSecurityGroups/" + asg,
              deployed: JSON.stringify(ipv6.has(asg)),
              azure: JSON.stringify(held6.has(asg)),
            },
          ],
    ),
  ];
}

/** ASGs on an IPv6 IP configuration of the network interface that not every
 * IPv4 IP configuration holds. The azurerm association (v4 and v5) collects
 * the ASGs of all IP configurations and writes them on the IPv4 ones, so a
 * Terraform apply on this interface would add them there (ADR 0006). */
export function ipv6OnlyAsgs(resource: Document) {
  const all = ipConfigurations(record(resource.properties));
  const ipv4 = all.filter(isIpv4).map((config) => new Set(configAsgs(config)));
  const ipv6 = all.filter((config) => !isIpv4(config)).flatMap(configAsgs);
  return [...new Set(ipv6)]
    .filter((asg) => !ipv4.every((held) => held.has(asg)))
    .sort();
}

export function armDifferences(resource: Document | null, target: ArmBaseline) {
  const changes: { field: string; deployed: string; azure: string }[] = [];
  function compare(field: string, deployed: unknown, azure: unknown) {
    if (!isDeepStrictEqual(deployed, azure))
      changes.push({
        field,
        deployed: JSON.stringify(deployed ?? null),
        azure: JSON.stringify(azure ?? null),
      });
  }
  if (!resource) {
    compare("resource", true, false);
    return changes;
  }
  const props = record(resource.properties);
  if (target.kind === "subnet") {
    const association = subnetAssociation(props);
    if (association === undefined || association === "")
      throw new Error("Incomplete subnet association.");
    compare("networkSecurityGroup", key(target.nsgId), association);
    return changes;
  }
  if (target.kind === "nic") return memberDifferences(resource, target);
  if (target.kind === "asg") {
    const tags = markerTags(resource);
    // A null marker expects the ASG untagged, as when it is adopted in place.
    // The inventory counts an ASG with an empty owner as untagged too.
    for (const name of markers)
      if (name in target.tags)
        compare(
          "tags/" + name,
          target.tags[name],
          target.tags[name] === null && tags[name] === ""
            ? null
            : (tags[name] ?? null),
        );
    if (target.location !== null && typeof resource.location === "string")
      compare("location", key(target.location), key(resource.location));
    return changes;
  }
  const expected = new Map(
    normalizeRules(target.rules).map((rule) => [rule.name, rule.properties]),
  );
  const observed = new Map(
    normalizeRules(props.securityRules).map((rule) => [
      rule.name,
      rule.properties,
    ]),
  );
  for (const name of [
    ...new Set([...expected.keys(), ...observed.keys()]),
  ].sort())
    compare("securityRules/" + name, expected.get(name), observed.get(name));
  const tags = markerTags(resource);
  for (const name of markers)
    compare(
      "tags/" + name,
      target.kind === "nsg"
        ? target.tags[name]
        : target.recoveryMarkers?.[name],
      tags[name],
    );
  if (target.kind === "adoptedNsg") return changes;
  if (typeof resource.location !== "string")
    throw new Error("Missing resource location.");
  if (target.location !== null)
    compare("location", key(target.location), key(resource.location));
  compare(
    "flushConnection",
    target.flushConnection,
    props.flushConnection ?? false,
  );
  return changes;
}

export function armMatches(
  resource: Document | null,
  target: ArmBaseline | null,
) {
  if (!resource || !target) return resource === target;
  if (target.kind === "subnet")
    return subnetAssociation(record(resource.properties)) === key(target.nsgId);
  if (target.kind === "nic" || target.kind === "asg")
    return armDifferences(resource, target).length === 0;
  const props = record(resource.properties);
  const rulesMatch = isDeepStrictEqual(
    normalizeRules(props.securityRules),
    normalizeRules(target.rules),
  );
  const tags = markerTags(resource);
  if (target.kind === "adoptedNsg")
    return (
      rulesMatch &&
      isDeepStrictEqual(tags, target.recoveryMarkers ?? {}) &&
      associationsMatch(props.subnets, target.subnetIds) &&
      associationsMatch(props.networkInterfaces, target.nicIds)
    );
  return (
    rulesMatch &&
    markers.every((name) => tags[name] === target.tags[name]) &&
    typeof resource.location === "string" &&
    (target.location === null ||
      key(resource.location) === key(target.location)) &&
    (props.flushConnection ?? false) === target.flushConnection
  );
}

export function armWritePayload(live: Document | null, target: ArmTarget) {
  const properties = { ...(live ? record(live.properties) : {}) };
  for (const name of ["provisioningState", "resourceGuid"])
    Reflect.deleteProperty(properties, name);
  const tags = () => ({
    ...Object.fromEntries(
      Object.entries(record(live?.tags ?? {})).filter(
        ([name]) => !markers.includes(name.toLowerCase()),
      ),
    ),
    ...(target.kind === "nsg" || target.kind === "asg" ? target.tags : {}),
  });
  if (target.kind === "asg")
    return {
      location: target.location ?? live?.location,
      tags: tags(),
      properties,
    };
  if (target.kind === "nic") {
    if (!live) throw new Error("Missing network interface.");
    const managed = nicManaged(target);
    const ipv6 = new Set((target.ipv6 ?? []).map((id) => id.toLowerCase()));
    // The write sends the IPv6 IP configurations back with the ASGs they
    // hold, except a Managed ASG someone put there (ADR 0006).
    properties.ipConfigurations = ipConfigurations(properties).map((config) => {
      const held = configAsgs(config);
      const kept = held.filter((id) => !managed.has(id));
      if (!isIpv4(config)) {
        const asgs = held.filter((id) => !managed.has(id) || ipv6.has(id));
        return asgs.length === held.length
          ? config
          : {
              ...config,
              properties: {
                ...record(config.properties ?? {}),
                applicationSecurityGroups: asgs.map((id) => ({ id })),
              },
            };
      }
      const asgs = [
        ...new Set([...kept, ...target.asgs.map((id) => id.toLowerCase())]),
      ];
      return {
        ...config,
        properties: {
          ...record(config.properties ?? {}),
          applicationSecurityGroups: asgs.map((id) => ({ id })),
        },
      };
    });
    return {
      ...(live.extendedLocation != null && {
        extendedLocation: live.extendedLocation,
      }),
      location: live.location,
      ...(live.tags != null && { tags: live.tags }),
      properties,
    };
  }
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
    tags: tags(),
    properties: {
      ...properties,
      securityRules: target.rules,
      flushConnection: target.flushConnection,
    },
  };
}

// ARM messages can echo credentials, request payloads and unrelated resource IDs.
// Keep diagnostic sentences composed of known network terms; redact free-form values.
const diagnosticWords = new Set(
  "a access action address addresses already an and another application applied approved as association at authorization available azure because been by can canceled cannot change check client configuration configured conflict conflicting connection could create credentials current delete denied deployment destination different disallowed does during endpoint error exists failed failure for found from gateway group has have in insufficient invalid is it limit linked locked match maximum missing must network no not of on only operation or outbound overlapping permission permissions please policy port prefix priority private properties provisioning public read rejected request requested required resource retry role rule rules security service source state subnet subnets subscription succeeded supported target temporarily that the this timeout to traffic unavailable update use valid validation value virtual was while with within write your".split(
    " ",
  ),
);

function providerError(body: string | null | undefined) {
  try {
    const root = record(JSON.parse(body ?? ""));
    const error = record(root.error ?? record(root.properties).error);
    const code =
      typeof error.code === "string" &&
      /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(error.code)
        ? error.code
        : "";
    if (typeof error.message !== "string") return code;
    const message = error.message.slice(0, 1024);
    const action =
      /\b(Microsoft\.Network\/[a-zA-Z]+(?:\/[a-zA-Z]+){0,2}\/(?:action|read|write|delete))\b/i.exec(
        message,
      )?.[1];
    const safe = message
      .split(/[.!?](?:\s|$)|[\r\n]/)
      .map((part) => part.trim())
      .filter(
        (part) =>
          part.length > 0 &&
          part.length <= 200 &&
          /^[a-z ,;-]+$/i.test(part) &&
          part
            .toLowerCase()
            .split(/[ ,;-]+/)
            .filter(Boolean)
            .every((word) => diagnosticWords.has(word)),
      )
      .slice(0, 2);
    if (action) safe.push("Required action: " + action);
    return [code, safe.join(". ")].filter(Boolean).join(" · ");
  } catch {
    return "";
  }
}

export class ArmFailure extends Error {
  constructor(
    message: string,
    readonly retryMs?: number,
    readonly writeRejected = false,
    readonly writeCooldownMs?: number,
    /** A write refused with 403 AuthorizationFailed: run the permission check again. */
    readonly authorizationFailed = false,
  ) {
    super(message);
  }
}

export function usableEtag(token: unknown): token is string {
  return typeof token === "string" && /^(?:W\/)?"[!#-~]+"$/.test(token);
}

type DispatchGate = <T>(send: () => Promise<T>) => Promise<T>;
export function deploymentArm(
  credential: TokenCredential,
  budget: AzureReadBudget,
  transport = createDefaultHttpClient(),
) {
  const pipeline = armPipeline(credential);
  const read = azureRead(credential, budget, transport);
  function valid(id: string, pattern: RegExp) {
    return (
      pattern.test(id) && !id.split("/").some((p) => p === "." || p === "..")
    );
  }
  function resourceUrl(id: string) {
    if (
      !valid(
        id,
        /^\/subscriptions\/[a-f\d-]{36}\/resourceGroups\/[\p{L}\p{N}_.()-]+\/providers\/Microsoft\.Network\/(?:(?:networkSecurityGroups|applicationSecurityGroups|networkInterfaces)\/[\w.-]+|virtualNetworks\/[\w.-]+\/subnets\/[\w.-]+)$/iu,
      )
    )
      throw new Error("Invalid network resource ID.");
    return new URL(arm + id + "?api-version=2026-01-01");
  }
  // The interface of a uniform scale set or AKS node belongs to its compute
  // resource, which only its owner changes. resourceUrl, and so every write,
  // refuses it.
  function readUrl(id: string) {
    return valid(
      id,
      /^\/subscriptions\/[a-f\d-]{36}\/resourceGroups\/[\p{L}\p{N}_.()-]+\/providers\/Microsoft\.Compute\/virtualMachineScaleSets\/[\w.-]+\/virtualMachines\/[\w.-]+\/networkInterfaces\/[\w.-]+$/iu,
    )
      ? new URL(arm + id + "?api-version=2018-10-01")
      : resourceUrl(id);
  }
  async function request(
    url: URL,
    method: "GET" | "PUT" | "DELETE" | "PATCH",
    body?: object,
    etag?: string,
    create = false,
    dispatchDeadline?: number | (() => Promise<number>),
    gate?: DispatchGate,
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
      const permit = dispatchDeadline ?? performance.now() + armWriteTimeoutMs;
      const response = await pipeline.sendRequest(
        method === "GET"
          ? transport
          : {
              async sendRequest(request) {
                // A credential challenge can ask the SDK to send again.
                if (dispatched)
                  throw new ArmFailure(
                    "ARM write requires a fresh permit.",
                    250,
                  );
                // Authentication may block after the lease check. A paused holder
                // cannot dispatch an old permit after takeover's timeout allowance.
                const deadline =
                  typeof permit === "function" ? await permit() : permit;
                const dispatch = () => {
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
                };
                return gate ? gate(dispatch) : dispatch();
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
      budget
        .run(
          "arm:" + (url.pathname.split("/")[2]?.toLowerCase() ?? "management"),
          send,
        )
        .catch((error: unknown) => {
          // A read that loses its connection or times out is transient, like a
          // 5xx answer: callers retry it instead of failing the Deployment.
          if (error instanceof ArmFailure || error instanceof AzureReadDeferred)
            throw error;
          throw new ArmFailure("ARM read unavailable.", 1000);
        });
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
      const code = providerError(response.bodyAsText);
      throw new ArmFailure(
        "ARM HTTP " + String(response.status) + (code ? " " + code : ""),
        transient ? delay : undefined,
        method !== "GET" &&
          response.status >= 400 &&
          response.status < 500 &&
          response.status !== 408,
        method !== "GET" && response.status === 429 ? delay : undefined,
        method !== "GET" &&
          response.status === 403 &&
          code.split(" · ")[0] === "AuthorizationFailed",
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
      const { response } = await request(readUrl(id), "GET");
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
    async handover(
      id: string,
      previous: string,
      current: string,
      gate: DispatchGate,
    ) {
      if (
        !/\/(networkSecurityGroups|applicationSecurityGroups)\/[^/]+$/i.test(id)
      )
        throw Error("Invalid Handover resource");
      const live = await this.get(id);
      if (!live) throw Error("Handover resource disappeared");
      const tags = record(live.tags);
      const marker = Object.keys(tags).find(
        (k) => k.toLowerCase() === "nsgfw-managed-by",
      );
      if (
        !marker ||
        (tags[marker] !== previous && tags[marker] !== current) ||
        !usableEtag(live.etag)
      )
        throw Error("Handover ownership changed");
      if (tags[marker] === current) return;
      await request(
        resourceUrl(id),
        "PATCH",
        { tags: { ...tags, [marker]: current } },
        live.etag,
        false,
        undefined,
        gate,
      );
      const confirmed = await this.get(id);
      if (!confirmed || record(confirmed.tags)[marker] !== current)
        throw Error("Handover awaits readback");
    },
    async write(
      id: string,
      live: Document | null,
      target: ArmTarget | null,
      dispatchDeadline?: number | (() => Promise<number>),
      gate?: DispatchGate,
    ) {
      if (live && !usableEtag(live.etag))
        throw new ArmFailure("Missing or invalid ARM resource ETag.");
      if (!live && target?.kind !== "nsg" && target?.kind !== "asg")
        throw new ArmFailure("Missing ARM resource for conditional write.");
      const { response, delay } = await request(
        resourceUrl(id),
        target ? "PUT" : "DELETE",
        target ? armWritePayload(live, target) : undefined,
        typeof live?.etag === "string" ? live.etag : undefined,
        !live && !!target,
        dispatchDeadline,
        gate,
      );
      if (response.status === 404 && target)
        throw new ArmFailure(
          ["ARM HTTP 404", providerError(response.bodyAsText)]
            .filter(Boolean)
            .join(" "),
          undefined,
          true,
        );
      const operation =
        response.headers.get("azure-asyncoperation") ??
        response.headers.get("location");
      let succeeded = false;
      if (
        target &&
        (response.status === 200 || response.status === 201) &&
        response.bodyAsText
      ) {
        // An accepted write can have an empty or incomplete response. Only an
        // explicit terminal state starts Settle before the confirming GET.
        try {
          const resource = record(JSON.parse(response.bodyAsText));
          succeeded =
            (resource.id === undefined || key(resource.id) === key(id)) &&
            key(record(resource.properties).provisioningState) === "succeeded";
        } catch {
          // Reconcile the accepted write through its monitor or resource.
        }
      }
      return {
        succeeded,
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
          reason: providerError(response.bodyAsText),
        };
      return {
        done: status === "succeeded" || (!status && response.status !== 202),
        terminal: status === "succeeded",
        delay,
      };
    },
  };
}
