import { z } from 'zod';
import { dataRoomPathPattern, fullDataRoomPathMessage } from '../domain/dataRoomPath';

export const DataRoomFolderPath = z.string().regex(dataRoomPathPattern, fullDataRoomPathMessage)
  .describe('The full path of a data room folder on this PC');
