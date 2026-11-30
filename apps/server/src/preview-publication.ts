import { finishPreview as persistPreview, type PreviewClaim } from "@nsgfw/db";

export interface PreviewJob extends PreviewClaim {
  // Structured cloning shares this cell only with the thread running this claim.
  publication: Int32Array<SharedArrayBuffer>;
}

export const Publication = { Inactive: 0, Pending: 1, Committed: 2 } as const;

export function previewJob(claim: PreviewClaim): PreviewJob {
  return {
    ...claim,
    publication: new Int32Array(
      new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
    ),
  };
}

export async function finishPreview(
  db: Parameters<typeof persistPreview>[0],
  job: PreviewJob,
  artifact: Parameters<typeof persistPreview>[2],
) {
  Atomics.store(job.publication, 0, Publication.Pending);
  let committed = false;
  try {
    committed = await persistPreview(db, job, artifact);
    return committed;
  } finally {
    Atomics.store(
      job.publication,
      0,
      committed ? Publication.Committed : Publication.Inactive,
    );
  }
}
