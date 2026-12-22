import { useState, useEffect } from "react";
import type { Workload } from "@nsgfw/model";
import { useText } from "./Console.js";

interface Candidate {
  workload: Workload;
  namePattern: string;
  groupId: string;
  zones: string[];
}

export function WorkloadPicker({
  value,
  onChange,
}: {
  value: { name: string; workloads: Workload[] };
  onChange: (members: Workload[]) => void;
}) {
  const t = useText();
  const [entries, setEntries] = useState<Candidate[]>([]);
  const [query, setQuery] = useState("");
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/objects/workloads", {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (r) => {
        if (!r.ok) throw new Error();
        const rows = (await r.json()) as Candidate[];
        if (!controller.signal.aborted) {
          setEntries(rows);
          setState("ready");
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setState("error");
      });
    return () => {
      controller.abort();
    };
  }, []);
  const selected = new Map(value.workloads.map((w) => [w.id, w]));
  function toggle(workloads: Workload[], checked: boolean) {
    const next = new Map(selected);
    for (const w of workloads) {
      if (checked) next.set(w.id, selected.get(w.id) ?? w);
      else next.delete(w.id);
    }
    onChange([...next.values()]);
  }
  const matches = entries.filter(({ workload: w, zones }) =>
    [w.name, w.id, w.vmId, ...w.addresses.map((c) => c.address), ...zones]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const vms = new Map<string, Workload[]>();
  for (const { workload: w } of entries)
    if (w.vmId) {
      const nics = vms.get(w.vmId) ?? [];
      nics.push(w);
      vms.set(w.vmId, nics);
    }
  const groups = new Map<string, Workload[]>();
  for (const w of value.workloads) {
    const group = w.kind === "privateEndpoint" ? "" : w.vnetId;
    const list = groups.get(group) ?? [];
    list.push(w);
    groups.set(group, list);
  }
  return (
    <section>
      <label className="rule-field">
        {t("searchWorkloads")}
        <input
          type="search"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
          }}
          onKeyDown={(e) => {
            // Enter would submit the form around the search.
            if (e.key === "Enter") e.preventDefault();
          }}
        />
      </label>
      {state === "error" && <p role="alert">{t("editFailure")}</p>}
      {state === "ready" && !matches.length && <p>{t("noWorkloads")}</p>}
      {[
        ...new Set(
          matches.flatMap(({ workload: w }) => (w.vmId ? [w.vmId] : [])),
        ),
      ].map((id) => {
        const nics = vms.get(id) ?? [];
        return (
          <label className="rule-field" key={id}>
            <span>
              <input
                type="checkbox"
                checked={nics.every((w) => selected.has(w.id))}
                onChange={(e) => {
                  toggle(nics, e.target.checked);
                }}
              />{" "}
              VM · {id.split("/").at(-1)}
            </span>
          </label>
        );
      })}
      {matches.map(({ workload: w }) => (
        <label className="rule-field" key={w.id}>
          <span>
            <input
              type="checkbox"
              checked={selected.has(w.id)}
              onChange={(e) => {
                toggle([w], e.target.checked);
              }}
            />{" "}
            {w.name} · {w.addresses.map((c) => c.address).join(", ")}
          </span>
        </label>
      ))}
      {!!groups.size && <h3>{t("selectedWorkloads")}</h3>}
      {[...groups].map(([vnet, members]) => {
        const template = entries.find(
          (e) => e.workload.vnetId === vnet,
        )?.namePattern;
        const name =
          members
            .find((w) => w.managedAsgId)
            ?.managedAsgId?.split("/")
            .at(-1) ??
          template?.replaceAll("{object}", () =>
            value.name.replace(/[^a-z0-9._-]+/gi, "-"),
          );
        return (
          <fieldset key={vnet}>
            <legend>
              {vnet
                ? [vnet.split("/").at(-1), name].filter(Boolean).join(" · ")
                : t("endpointMembers")}
            </legend>
            {members.map((w) => (
              <label className="rule-field" key={w.id}>
                <span>
                  <input
                    type="checkbox"
                    checked
                    onChange={() => {
                      toggle([w], false);
                    }}
                  />{" "}
                  {w.name}
                </span>
              </label>
            ))}
          </fieldset>
        );
      })}
    </section>
  );
}
