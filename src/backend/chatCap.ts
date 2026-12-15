/**
 * The reply cap of a chat-completions call, named the way the route's server reads it. OpenAI's Chat Completions
 * reference names `max_completion_tokens` and deprecates `max_tokens`, and Azure's v1 reference follows it. A generic
 * OpenAI-compatible gateway reads `max_tokens`: Ollama reads no other name, and LiteLLM's generic route renames the
 * first to the second for the same reason. vLLM and oMLX read both. `max_tokens` is the one name every one of
 * them reads.
 */
export function chatCap(route: 'azure' | 'gateway' | 'chatgpt' | undefined, tokens: number): Record<string, number> {
  return route === 'gateway' ? { max_tokens: tokens } : { max_completion_tokens: tokens };
}
