import { control, type Control } from '../control';
import { oauthSignIn, type BrowserSignIn } from './oauth';
import { bedrockSignIn } from './bedrockSignIn';
import { chatgptSignIn, type ChatgptDeps } from './chatgptSignIn';

/** `chatgpt` is where the ChatGPT account sign-in keeps its session; without it that service has no browser sign-in. */
export function providerSignIn(c: Control = control, chatgpt?: Pick<ChatgptDeps, 'store'>) {
  switch (c.models.service) {
    case 'gateway':
      return (io: BrowserSignIn) => oauthSignIn({ ...c.gateway, clientId: c.signIn.clientId }, io);
    case 'azure': {
      const authority = `https://login.microsoftonline.com/${c.azure.tenant}/oauth2/v2.0`;
      return (io: BrowserSignIn) => oauthSignIn({
        authorize: `${authority}/authorize`, token: `${authority}/token`, clientId: c.signIn.clientId,
        scope: 'https://cognitiveservices.azure.com/.default', prompt: 'select_account', redirectHost: 'localhost',
      }, io);
    }
    case 'bedrock':
      return (io: BrowserSignIn) => bedrockSignIn(c.bedrock, io);
    case 'vertex':
      return (io: BrowserSignIn) => oauthSignIn({
        authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token',
        clientId: c.signIn.clientId, scope: 'https://www.googleapis.com/auth/cloud-platform', prompt: 'select_account',
      }, io);
    case 'chatgpt':
      return chatgpt && ((io: BrowserSignIn) => chatgptSignIn({ ...chatgpt }, io));
    default:
      return undefined;
  }
}
