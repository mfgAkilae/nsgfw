export const draftChanged = "nsgfw:draft-changed";
export class DraftWriteEvent extends Event {
  constructor() {
    super(draftChanged);
  }
}
export function afterDraftWrite(response: Response) {
  if (response.ok) window.dispatchEvent(new DraftWriteEvent());
  return response;
}
