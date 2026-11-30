import type { LibraryObject } from "./rule-api.js";
import { afterDraftWrite } from "./draft-events.js";

export function writeObject(
  token: string,
  object: LibraryObject,
  verb: "create" | "edit" | "delete",
) {
  const collection =
    object.kind === "service"
      ? "services"
      : object.kind === "serviceGroup"
        ? "serviceGroups"
        : "addresses";
  return fetch(
    "/api/objects/" + collection + "/" + encodeURIComponent(object.id),
    {
      method: verb === "delete" ? "DELETE" : "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        verb === "delete"
          ? { token }
          : {
              token,
              verb,
              object:
                object.kind === "managedAsg"
                  ? { ...object, workloads: object.workloads.map((w) => w.id) }
                  : object,
            },
      ),
    },
  ).then(afterDraftWrite);
}

export function objectDetail(object: LibraryObject) {
  switch (object.kind) {
    case "ip":
      return object.address;
    case "cidr":
      return object.prefix;
    case "externalAsg":
      return object.asgId;
    case "vnet":
      return object.vnetId;
    case "subnet":
      return object.subnetId;
    case "serviceTag":
      return object.tag;
    case "service":
      return "ports" in object
        ? object.protocol.toUpperCase() +
            " " +
            String(object.ports.from) +
            "–" +
            String(object.ports.to)
        : object.protocol.toUpperCase();
    default:
      return "";
  }
}

export function matchesObject(object: LibraryObject, query: string) {
  if ((object.name + " " + objectDetail(object)).toLowerCase().includes(query))
    return true;
  if (!("ports" in object) || !/^\d+$/.test(query)) return false;
  const port = Number(query);
  return object.ports.from <= port && port <= object.ports.to;
}

// A multi-select reports DOM order. Keep the stored order of retained IDs
// and append additional selections. Return the original array for a no-op.
export function selectedReferences(
  original: string[],
  chosen: readonly string[],
) {
  const selected = new Set(chosen);
  const originalIds = new Set(original);
  const added = [...selected].filter((id) => !originalIds.has(id));
  const retained = original.filter((id) => selected.has(id));
  return !added.length && retained.length === original.length
    ? original
    : [...retained, ...added];
}
