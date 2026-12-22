# Known chat templates

Reference templates QuantRay compares against, and the false-alarm test corpus: every file here
must scan without a QUARANTINE in every agent state (see `test/corpus.test.ts`).

- `*.jinja` at the top level are copied unchanged from llama.cpp's `models/templates/` folder
  (vendored in llama-cpp-python 0.3.38 on PyPI), which collects the chat templates published
  by each model's authors. llama.cpp is MIT licensed (`LICENSE-llama.cpp`); each template
  belongs to its model's authors.
- `gguf/*.jinja` are templates read out of official GGUF files on Hugging Face by the
  `harvest-templates` workflow. `gguf/SOURCES.json` says which file each came from.

Run `npm run known` after adding a file to regenerate `src/core/template/known-data.ts`.
