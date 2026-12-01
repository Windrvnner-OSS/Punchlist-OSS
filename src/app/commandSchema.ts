/** The JSON Schema of a command's input, generated from its zod schema, so a caller outside the window can read it. */
import { z } from 'zod';
import type { Command } from './command';

export const inputSchemaOf = (command: Command<any, any>): object => z.toJSONSchema(command.input, { io: 'input' });
