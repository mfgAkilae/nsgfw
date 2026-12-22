import { anyAddress, anyService } from "@nsgfw/model";
import { useState } from "react";
import { useText } from "./Console.js";
import { blankObject, type ObjectDraft } from "./ObjectEditor.js";
import { matchesObject, selectedReferences } from "./object-api.js";
import type { RuleWorkspace } from "./rule-api.js";

export function ObjectPicker({
  data,
  selection,
  service,
  change,
  open,
  control,
}: {
  data: RuleWorkspace;
  selection: string[];
  service: boolean;
  change: (ids: string[]) => void;
  open: (draft: ObjectDraft) => void;
  control: { id: string; "aria-invalid": boolean; "aria-describedby"?: string };
}) {
  const t = useText(),
    [search, setSearch] = useState("");
  const family = service ? "service" : "address";
  const objects = data.objects.filter(
    (o) => (o.kind === "service" || o.kind === "serviceGroup") === service,
  );
  const match = (text: string) =>
    text.toLowerCase().includes(search.trim().toLowerCase());
  const prefixes = new Map(data.zones.map((z) => [z.id, z.prefixes.join(" ")]));
  const builtin = service ? anyService : anyAddress;
  const tags = service ? [] : data.serviceTags.filter(match);
  return (
    <>
      <input
        type="search"
        aria-label={t("objectSearch")}
        placeholder={t("objectSearch")}
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
        }}
        onKeyDown={(e) => {
          // Enter would submit the form around the search.
          if (e.key === "Enter") e.preventDefault();
        }}
      />
      <select
        {...control}
        multiple
        size={4}
        value={selection}
        onChange={(e) => {
          const ids = Array.from(e.target.selectedOptions, (o) => o.value);
          change(selectedReferences(selection, ids));
        }}
      >
        <optgroup label={t("objects")}>
          <option value={builtin.id}>{builtin.name}</option>
          {objects
            .filter(
              (o) =>
                selection.includes(o.id) ||
                matchesObject(o, search.trim().toLowerCase()),
            )
            .map((o) => (
              <option value={o.id} key={o.id}>
                {o.name}
              </option>
            ))}
        </optgroup>
        {!service && (
          <optgroup label={t("zones")}>
            {data.zoneNames
              .filter(
                (z) =>
                  selection.includes(z.id) ||
                  match(z.name + " " + (prefixes.get(z.id) ?? "")),
              )
              .map((z) => (
                <option key={z.id} value={z.id}>
                  {z.name}
                </option>
              ))}
          </optgroup>
        )}
      </select>
      {objects
        .filter((o) => selection.includes(o.id))
        .map((o) => (
          <button
            type="button"
            className="basic-button"
            key={o.id}
            onClick={() => {
              open({ object: o, creating: false, family });
            }}
          >
            {o.name}
          </button>
        ))}
      {!service && tags.length > 0 && (
        <select
          aria-label={t("serviceTags")}
          value=""
          onChange={(e) => {
            const tag = e.target.value;
            const existing = objects.find(
              (o) => o.kind === "serviceTag" && o.tag === tag,
            );
            if (existing)
              change([
                ...new Set([
                  ...selection.filter((id) => id !== builtin.id),
                  existing.id,
                ]),
              ]);
            else
              open({
                object: {
                  id: crypto.randomUUID(),
                  kind: "serviceTag",
                  name: tag,
                  tag,
                },
                creating: true,
                family,
              });
          }}
        >
          <option value="">{t("serviceTags")}</option>
          {tags.map((tag) => (
            <option key={tag}>{tag}</option>
          ))}
        </select>
      )}
      <button
        type="button"
        className="basic-button"
        onClick={() => {
          open({
            creating: true,
            family,
            object: blankObject(service ? "service" : "ip"),
          });
        }}
      >
        {t("newObject")}
      </button>
    </>
  );
}
