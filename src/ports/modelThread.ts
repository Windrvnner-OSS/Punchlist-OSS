import { z } from 'zod';

const cellIndex = z.number().int().positive();
const cellRange = z.object({ first: cellIndex, last: cellIndex });

/** The thread the model service keeps for a chat, as the last answer left it. */
export const modelThreadSchema = z.object({
  id: z.string().describe('The conversation’s id in the model service'),
  model: z.string().describe('The model the conversation was held with'),
  tokens: z.number().describe('How many tokens the conversation holds'),
  opened: z.array(z.object({
    dealId: z.string().describe('The deal the document is in'),
    docId: z.string().describe('The document'),
    listed: z.boolean().describe('Whether the document is listed to the main model'),
    shown: z.array(z.object({ sheet: z.string(), rows: cellRange, columns: cellRange })).optional()
      .describe('The workbook cell ranges shown to the model when the read was partial'),
    wholeWorkbook: z.literal(true).optional().describe('The whole workbook was shown to the model'),
  })).describe('The documents it has opened'),
  listedHandles: z.array(z.string()).optional().describe('Document handles shown for use in read calls'),
  // The questions this thread may name in its answers (#1665).
  questions: z.array(z.string()).optional().describe('The questions it has shown the model, by id'),
  transcript: z.string().optional().describe('The file that holds the conversation as it was last compacted'),
  mode: z.enum(['inline', 'native']).optional()
    .describe('How tools are called in the conversation; it stays in the way it began in'),
  calls: z.array(z.string()).optional().describe('The tool calls the last answer was given by, in call order'),
});

export type ModelThread = z.infer<typeof modelThreadSchema>;
