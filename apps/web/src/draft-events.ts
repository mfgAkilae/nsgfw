export const draftChanged = "nsgfw:draft-changed";

export class LocalDraftWrite extends Event {
  constructor(readonly changeSetId: string) {
    super(draftChanged);
  }
}

export function afterDraftWrite(response: Response, changeSetId?: string) {
  if (response.ok)
    window.dispatchEvent(
      changeSetId ? new LocalDraftWrite(changeSetId) : new Event(draftChanged),
    );
  return response;
}
