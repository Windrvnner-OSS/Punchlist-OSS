export function escapeXmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escapeXmlTextAndQuotes(text: string): string {
  return escapeXmlText(text).replace(/"/g, '&quot;');
}
