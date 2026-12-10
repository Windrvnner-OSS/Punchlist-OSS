import { copiedFields } from '../domain/errors';

export class PunchlistFolderFault extends Error {
  constructor(message: string, options: ErrorOptions) {
    super(message, options);
    Object.assign(this, copiedFields(options.cause));
  }
}
