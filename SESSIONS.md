# Sessions the scripts do not export

If you used anything the check script does not list, such as ChatGPT on the web for planning, add a line here: what you used, what it was for, and a link or an exported file.

## Removed before submission

One passage of the first session (2026-12-02, about 18:41 to 18:45 UTC, roughly a thousand lines) is replaced in the export by a bracketed note. In it, at my request, the agent read and summarized a private project of mine in a folder outside this repository, so I could compare its audit design with the extension table. It is about that project, not about Rental Desk, and I do not have the right to share it. Nothing about Rental Desk was removed; the outcome of the comparison, the narrow append-only `rental_extensions` table, is in DECISIONS.md. A handful of later lines that referred back to that project or its folder are reworded to "private project" and the folder name is masked.

The removal is done by `node scripts/redact-private.mjs`, run after `node scripts/submit.mjs` regenerates the export; the script is in this repository so the edit is visible and repeatable.
