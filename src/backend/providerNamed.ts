/** How an error message starts: the provider, and the model when the call named one, such as "OpenAI (gpt-5)". */
export const calledBy = (provider: string, model?: string): string => (model ? `${provider} (${model})` : provider);
