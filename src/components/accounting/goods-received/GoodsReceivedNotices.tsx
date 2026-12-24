/** The messages of the new goods received note form: an error, a send with no answer yet, and a saved note. */
import { useEffect, useRef } from 'react';
import Link from 'next/link';

export interface GoodsReceivedNotice {
  error?: string;
  /** A send whose outcome is not known: it stays until a later send is answered, whatever else goes wrong meanwhile. */
  unconfirmed?: boolean;
  saved?: string;
}

const red = 'p-3 bg-red-50 dark:bg-red-900/20 rounded-xl border border-red-200 dark:border-red-800 text-red-700 dark:text-red-400 text-sm';
const green = 'p-3 bg-emerald-50 dark:bg-emerald-900/20 rounded-xl border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400 text-sm';

export function GoodsReceivedNotices({ notice, onNewNote }: { notice: GoodsReceivedNotice; onNewNote: () => void }) {
  const { error, unconfirmed, saved } = notice;
  const shown = Boolean(error || unconfirmed || saved);
  const box = useRef<HTMLDivElement>(null);
  // On a phone the button is far below. By the object, not its text, so that the same message twice is shown twice.
  useEffect(() => { if (notice.error || notice.unconfirmed || notice.saved) box.current?.scrollIntoView?.({ block: 'center' }); }, [notice]);

  return (
    <div ref={box} className={shown ? 'space-y-3' : '-mb-5' /* takes back the column's gap while there is nothing to show */}>
      {error && <div role="alert" className={red}>{error}</div>}
      {unconfirmed && (
        <div role="alert" className={red}>
          It is not confirmed whether the note was saved. Press Create GRN again here: it will not be booked twice. If you leave or reload this page, check the goods received list first.
        </div>
      )}
      {/* Always there: a screen reader reads out a change of its text, not a box that appears with the text in it. */}
      <div role="status">
        {saved && (
          <div className={green}>
            {saved} <Link href="/accounting/goods-received" className="underline">Open the goods received list</Link>
            {' · '}<button type="button" onClick={onNewNote} className="underline">Start a new note</button>
          </div>
        )}
      </div>
    </div>
  );
}
