# Document fences (#1709)

Use the existing fence helper at each prompt boundary for document-derived prose. Generate the marker code
inside each helper call. A request-wide marker would require carrying state through independent prompt and
connector builders and coordinating it with kept conversation systems. Matching each opening and closing
marker locally lets the same rule describe existing and new blocks.

Identify compacted transcripts explicitly through the upload path for inline connectors and through the prompt
for attached files. Use the existing #1667 distinction between source files and the person's conversation.
