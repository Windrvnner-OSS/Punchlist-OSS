import { selectAfterQuestionDelete } from '../app/questionFields';
import { commitWindowField, windowCatalog } from '../app/windowCatalog';
import type { Store } from '../app/store';
import type { Question, QuestionStatus } from '../domain/model';
import { EditField } from './editField';
import { readQuestion } from '../app/fieldDrafts';
import { AskFirst } from './dialogs';
import { useWindowApproval } from './windowApproval';

export function useQuestionRecordActions(
  store: Store, question: Question, nextId: string | null, onDeleted: (id: string) => void,
) {
  const { dealId, id: questionId, n } = question;
  const input = { dealId, questionId };
  const catalog = windowCatalog(store);
  const approval = useWindowApproval(store, questionId);
  const setStatus = (status: QuestionStatus) =>
    void catalog.dispatch({ name: 'SetQuestionStatus', input: { ...input, status } });
  const renumber = () => void catalog.dispatch({ name: 'RenumberQuestion', input });
  const askDelete = () => void approval.ask({ name: 'DeleteQuestion', input });
  const remove = async () => {
    const result = await approval.approve();
    if (!result?.ok || result.value.kind !== 'command') return;
    selectAfterQuestionDelete(store, questionId, nextId);
    onDeleted(questionId);
    requestAnimationFrame(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      const row = document.querySelector<HTMLElement>('.md .li[tabindex="0"]');
      (row ?? document.getElementById('view'))?.focus({ preventScroll: true });
    });
  };
  const confirmDelete = approval.preview && <AskFirst ask={`Delete Q${n}?`} go="Delete"
    why="It can be restored from Deleted" onKeep={approval.cancel} onGo={() => void remove()} />;
  return { setStatus, renumber, askDelete, confirmDelete };
}


export function QuestionLoadFailure({ store, dealId }: { store: Store; dealId: string }) {
  const retry = () => void windowCatalog(store).dispatch({ name: 'RetryDeal', input: { dealId } });
  return <p class="loadfail" style="padding:16px 12px">Couldn’t load this deal’s questions.{' '}
    <button type="button" class="tundo" onClick={retry}>Retry</button></p>;
}

export function QuestionRenumber({ number, next, renumber }: { number: number; next: number; renumber: () => void }) {
  return <p class="loadfail qwarn" id="q-samenumber" role="status">Another question is also numbered {number}.{' '}
    <button type="button" class="linkb" id="q-renumber" onClick={renumber}>Make this one Q{next}</button></p>;
}

export function QuestionResponseField({ store, question, onText }: {
  store: Store; question: Question; onText: (text: string, base: string, elsewhere: boolean) => void;
}) {
  const { id: questionId, dealId, response, rev } = question;
  return <EditField keep={`${questionId}:response`} read={readQuestion(questionId, 'response')}
    label="Response" multiline className="rtext" placeholder="Type the response" value={response} rev={rev}
    onText={onText} commit={(value, base) => commitWindowField(store, {
      name: 'SetResponse', input: { dealId, questionId, response: value }, base,
    })} />;
}
