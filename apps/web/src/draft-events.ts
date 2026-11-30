export const draftChanged = "nsgfw:draft-changed";

export class DraftWriteEvent extends Event {
  constructor(readonly changeSetId?: string) {
    super(draftChanged);
  }
}

export class DraftClosedEvent extends Event {
  constructor(readonly changeSetId: string) {
    super(draftChanged);
  }
}

export function afterDraftWrite(response: Response, changeSetId?: string) {
  if (response.ok) window.dispatchEvent(new DraftWriteEvent(changeSetId));
  return response;
}
