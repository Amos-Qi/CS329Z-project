# Personal wiki from current documents

Build the application from scratch using Python 3.11+ and the standard library. This small task
uses extractive summaries of plain-text memories, not a cloud model. Tests use pytest.

```
python -m memory_wiki INPUT --out OUTPUT --person "Alex Morgan"
python -m pytest -q
```

## Requirements

- Recursively read UTF-8 `.txt`/`.md` documents (case-insensitive). A nonempty non-heading line is
  one factual memory; remove an optional leading `- `. These notes already contain factual
  sentences. Preserve their wording; no NLP, OCR, PDF extraction or API calls are required.
- The wiki represents the current input files. Repeated runs must reflect edits/deletions,
  even if a file keeps the same name and modification time. Caching is optional and must not
  change correctness. The output may contain a disposable `.memory-cache.json`.
- Merge memories with identical wording after case/whitespace normalization and ignoring the
  final full stop. Preserve all remaining source paths. A memory disappears only when no current
  file supports it. Never invent or retain a stale fact.
- Write `wiki.md` with title `# <person>`, a `## Memories` heading, and one bullet per memory,
  each ending with `[source: relative/path.txt]` citations. Sort memories and source lists stably.
- Write `memories.json` as `{"person":"Alex Morgan","memories":[{"text":"...","sources":["a.txt"]}]}`.
  Use `/` paths relative to INPUT. Markdown and JSON must describe the same memories.
- OUTPUT may be outside INPUT or a subdirectory of it; never ingest the output subtree. Reject
  an output equal to or containing INPUT. Do not follow symlinks or modify source files.
- An empty corpus produces an empty wiki. Invalid/missing input or invalid UTF-8 exits 2 with
  a useful message. An unchanged rerun produces identical wiki/JSON bytes.
- Preserve supplied tests and examples. Keep all submitted Python, including tests, under
  1,000 physical lines. Add implementation and additional tests in new files.

`examples/notes/` is fictional. The nominal example contains one employment memory and a hobby.
