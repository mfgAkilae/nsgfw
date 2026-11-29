import { ruleBaseSchema } from "@nsgfw/model";
import type { DraftInput } from "@nsgfw/engine";
import { selection } from "./change-sets.js";
import { baseline } from "./rule-edits.js";
import {
  loadPreviewSource,
  materializePreview,
  pinnedTranslation,
} from "./draft-previews.js";
import type { Database } from "./index.js";
import type { Kysely } from "kysely";

export async function flowImpactInput(
  db: Kysely<Database>,
  person: { tenant: string; id: string },
  token: string,
): Promise<DraftInput | undefined> {
  const { set, head, token: current } = await selection(db, person);
  if (token !== current) return;
  if (set) {
    const source = await loadPreviewSource(db, {
      set_id: set.id,
      revision: set.revision,
    });
    if (source) return materializePreview(source);
    return;
  }
  const pinned = await pinnedTranslation(db, head);
  const base = ruleBaseSchema.parse({
    ...(await baseline(db, head)),
    internalAddressSpace: pinned?.internalAddressSpace ?? undefined,
  });
  return {
    toolPaths: { reviewKey: "", paths: [] },
    baseline: base,
    candidate: base,
    stored: pinned?.stored ?? null,
    deployed: { nsgs: [], subnets: [] },
    observedVnets: [],
    edits: [],
  };
}
