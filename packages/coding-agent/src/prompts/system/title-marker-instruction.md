Output only the title wrapped in `<title>` and `</title>` tags, with nothing before or after. When the message carries no concrete task yet (a bare greeting, acknowledgement, small talk, or a request too vague to title without context you cannot see, e.g. "help" or "fix this"), output exactly `<title>none</title>`.
{{#if language}}
Write the title text in {{language}}. Keep the output form and any requested card format exactly as specified; use only uppercase Latin letters (A-Z) and digits for the card code.
{{/if}}
