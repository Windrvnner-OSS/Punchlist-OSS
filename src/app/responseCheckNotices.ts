import { failureText, type Result } from '../domain/result';
import type { ResponsesChecked } from '../ports';

/** When a response check finishes, publishes the full failure text or any withheld reasons for the person (#417). */
export function publishResponseCheckNotice(result: Result<ResponsesChecked>, publish: (text: string) => void): void {
  if (!result.ok) {
    publish(failureText(result.error));
    return;
  }

  const { notices = [], withheld = {} } = result.value;
  const reasons = [...new Set([...notices, ...Object.values(withheld)])];
  if (reasons.length) {
    publish(reasons.join(' '));
  }
}
