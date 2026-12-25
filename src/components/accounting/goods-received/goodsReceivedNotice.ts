/** What the new goods received note form says about a send. */
import { ApiRequestError } from '@/lib/apiFetch';

export interface GoodsReceivedNotice {
  error?: string;
  /** About a send whose outcome is not known: it stays until a later send is answered, whatever else goes wrong meanwhile. */
  unconfirmed?: string;
  saved?: string;
}

const UNCONFIRMED = 'It is not confirmed whether the note was saved. Press Create GRN again here: it will not be booked twice. If you leave or reload this page, check the goods received list first.';
/** The key may no longer be answered: the server would book the form as a new receipt. */
export const TOO_OLD = 'This form cannot be sent again: it was first sent too long ago, or the clock of this computer was changed. Check the goods received list, and if the note is not there, reload this page to open a new note.';

/** The notice after a send that did not save; `earlier` is what stood about an earlier send of the same form. */
export function sendFailure(err: unknown, earlier?: string): GoodsReceivedNotice {
  if (!(err instanceof ApiRequestError)) return { unconfirmed: UNCONFIRMED };
  // A 500 can be a COMMIT of unknown outcome. A 503 saved nothing itself, but an earlier send of the form may still be running.
  if (err.status >= 500) return { unconfirmed: UNCONFIRMED, error: err.status === 503 ? 'The server could not do this right now. Wait a moment before you try again.' : undefined };
  // The key's refusal only: this form's receipt is booked, and what is on the screen now differs from it.
  if (err.status === 422) return { error: 'This form was already saved, so the changed version was not. Check the goods received list, and open a new note for anything still to receive.' };
  // Any other refusal booked nothing, but does not settle an earlier send: that one can still be on its way, not yet at its key.
  return { error: err.message, unconfirmed: earlier };
}

/** The number of the note a 2xx says is saved. Without one it is not the app's answer (a sign-in page of a network, say), so it throws and the send stays unconfirmed. */
export async function savedNumber(res: Response): Promise<string> {
  const json = await res.json() as { data?: { grn_number?: unknown } | null } | null;
  const grn = json?.data?.grn_number;
  if (typeof grn !== 'string' || !grn) throw new Error('the answer has no goods received note number');
  return grn;
}
