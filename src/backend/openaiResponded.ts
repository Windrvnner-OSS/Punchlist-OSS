/** what the Responses API sends back, as much of it as the OpenAI connector reads */
export type Responded = {
  id: string;
  status?: string;
  incomplete_details?: { reason?: string } | null;
  error?: { message?: string; code?: string; diagnostic?: string } | null;
  output?: {
    type: string;
    content?: { type: string; text?: string; refusal?: string }[];
    call_id?: string;
    name?: string;
    arguments?: string;
  }[];
  usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } };
};
