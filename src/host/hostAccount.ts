import { control, type Control } from '../control';
import { chatgptSession } from './chatgptSession';
import { renewChatgptSignIn } from './chatgptSignIn';
import { userCrypt } from './credentialCrypt';
import { providerSignIn } from './providerSignIn';

/** Only real, SSO-enabled hosts get browser and account operations. */
export function hostAccount(localPath: string, real: boolean, config: Control = control) {
  if (!real || !config.signIn.sso) return {};
  const account = config.models.service === 'chatgpt' ? { store: chatgptSession(localPath, userCrypt()) } : undefined;
  return {
    browserSignIn: providerSignIn(config, account),
    renew: account && ((signal: AbortSignal) => renewChatgptSignIn(account, signal)),
  };
}
