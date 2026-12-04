import type { ComponentChildren, RefObject } from 'preact';
import { byDocument, fewDocuments } from '../app/citations';
import type { findingHistory, FindingHistoryEvent } from '../app/findings';
import { restsOnAllSources } from '../domain/cite';
import { localYmd, type Finding, type Source } from '../domain/model';
import { DocName } from './docName';
import type { Cited } from './findings';
import { fmtDate, whenInSentence } from './hooks';
import { SourceChips } from './research';

type History = ReturnType<typeof findingHistory>;
type SourcesList = {
  ref: RefObject<HTMLDetailsElement | null>;
  open: boolean;
  toggle: (open: boolean) => void;
  show: () => void;
};

export function FindingDetails({ finding, busy, onOpen, sources, history, Paragraph, children }: {
  finding: Finding;
  busy: boolean;
  onOpen: (source: Source) => void;
  sources: SourcesList;
  history: History;
  Paragraph: typeof Cited;
  children: ComponentChildren;
}) {
  const listed = !fewDocuments(finding.sources);
  const whole = restsOnAllSources(finding.body, finding.sources.length, finding.ownWords);
  const { previous, previousReview } = history;
  return <>
    <p class="qtxt" role="heading" aria-level={1}>{finding.title}</p>
    {children}
    {busy ? <div class="ai pending" aria-label="Updating"><span class="dots"><i /><i /><i /></span></div> : <>
      {!listed && <SourceChips sources={finding.sources} onOpen={onOpen} dealId={finding.dealId} />}
      {finding.body.map((text, index) => <p class="dtxt" key={index}>
        <Paragraph text={text} sources={finding.sources} onOpen={onOpen} whole={whole}
          onMore={listed ? sources.show : undefined} />
      </p>)}
      {listed && <SourceDetails docs={byDocument(finding.sources)} list={sources} onOpen={onOpen} />}
    </>}
    {finding.note && <><div class="lbl" style="margin-top:12px">Note</div>
      <p class="dtxt" style="white-space:pre-wrap">{finding.note}</p></>}
    {previous && <details class="prev"><summary>Previous version · {fmtDate(localYmd(previous.at))}
      {previousReview ? ` · reviewed by ${previousReview.by}` : ''}</summary>
      <p class="dtxt">{previous.text}</p>
    </details>}
  </>;
}

function SourceDetails({ docs, list, onOpen }: {
  docs: ReturnType<typeof byDocument>;
  list: SourcesList;
  onOpen: (source: Source) => void;
}) {
  return <details class="prev fsrcs" id="f-sources" ref={list.ref} open={list.open}
    onToggle={(event) => list.toggle(event.currentTarget.open)}>
    <summary>{docs.length} sources</summary>
    <div class="sgl">{docs.map(({ doc, pages }) => <div class="sgr" key={doc.docId}>
      <span class="sgd"><DocName name={doc.doc} /></span>
      <span class="sgp">{pages.map((source, index) => <button type="button" class="srcbtn" key={index}
        aria-label={`${doc.doc}, ${source.loc || 'open'}`} onClick={() => onOpen(source)}>
        {source.loc || 'Open'}</button>)}</span>
    </div>)}</div>
  </details>;
}

const HIST_TEXT: Record<FindingHistoryEvent['kind'], string> = {
  edited: 'Edited', status: 'Status changed', response: 'Response received', responseWithdrawn: 'Response removed',
  document: 'Document attached', reassessed: 'Updated', note: 'Note added',
};

function historyText(event: FindingHistoryEvent): string {
  if (event.kind === 'status' && (event.to === 'closed' || event.to === 'open')) {
    return `${event.to === 'closed' ? 'closed' : 'reopened'} by ${event.actor}`;
  }
  if (event.kind === 'note') return HIST_TEXT.note;
  return event.text ?? HIST_TEXT[event.kind];
}

export function FindingCaption({ finding, last, prefix, children }: {
  finding: Finding;
  last: History['last'];
  prefix: string;
  children: ComponentChildren;
}) {
  const { origin, raisedBy, raisedAt, reviewed } = finding;
  const raised = origin !== 'ai' && raisedBy ? `Raised by ${raisedBy} · ${fmtDate(localYmd(raisedAt))}`
    : `identified ${whenInSentence(raisedAt)}`;
  return <span>{prefix}{raised}
    {reviewed ? ` · reviewed by ${reviewed.by}, ${fmtDate(localYmd(reviewed.at))}` : ''}
    {last ? ` · ${historyText(last)} · ${whenInSentence(last.at)}` : ''}{children}</span>;
}
