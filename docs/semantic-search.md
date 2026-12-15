# Semantic search in selected documents

Use `semantic_search` when you have a small set of AFFiNE documents and want relevant excerpts from their actual blocks, tables, database cells or canvas elements. Begin with `search_docs` or `search_workspace` to choose the documents.

```json
{"workspaceId":"WORKSPACE","docIds":["PROJECT_PLAN","MEETING_NOTES"],"query":"deployment owners and automation","limit":5}
```

Pass 1–20 ordinary document IDs. You can filter the sources with `kinds` or omit it to search all supported types. Every call rereads the selected content and checks current AFFiNE document permissions. The response reports the model, excerpt scores, native source locators and AFFiNE links, together with coverage and truncation. Scores describe relative relevance within one call, so they are not probabilities or comparable across different scopes or models.

## Built-in local retrieval

The default model is `corpus-lsa-v1`. It builds a temporary weighted term matrix from up to 512 passages, then uses latent semantic analysis to rank passages with related term usage. It keeps combining marks with their words, including vowel signs in Indic scripts. For text that often runs together, it also compares adjacent pairs of visible characters. This helps with Chinese and Japanese phrases, Korean particles and unspaced text in Thai, Lao, Khmer and Myanmar scripts.

The local model works without a model download, external embedding service, or permanent index. The query and passages stay within the MCP process after the authorized AFFiNE reads. The process can reuse up to four fitted indexes for 60 seconds. It only reuses an index after retrieving and authorizing the same passages again. The response reports whether it reused an index.

Use terms found in the documents. Corpus analysis can connect terms that occur together, but it has no pretrained language knowledge and cannot reliably match unfamiliar terminology or translations. A small, varied corpus can be difficult to rank. Try a more specific scope, literal `search_workspace`, or the optional local model below.

## Use a local Ollama embedding model

Install an embedding model locally in an Ollama process you control. Enable offline mode on the Ollama process itself with `OLLAMA_NO_CLOUD=1`. Set these variables on the MCP server and restart it.

```bash
export AFFINE_SEMANTIC_OLLAMA_URL=http://127.0.0.1:11434
export AFFINE_SEMANTIC_OLLAMA_MODEL=bge-m3
```

Request `"provider": "ollama"` in a semantic search to use this model. The server only accepts an explicit `127.0.0.1` or IPv6 `[::1]` HTTP(S) origin. The MCP process and Ollama must share the same loopback interface, including when containerized. The MCP server checks that the daemon reports an installed local embedding model before sending search text, rejects cloud models and redirects, and sends no AFFiNE session credentials. Use an Ollama instance and model installation you control. An Ollama request sends the query and up to 96 selected passages to that local daemon. An unavailable daemon or unsupported model returns an actionable error without switching providers. [Ollama embedding API](https://docs.ollama.com/api/embed) · [Disable Ollama cloud features](https://docs.ollama.com/faq#how-do-i-disable-ollama-s-cloud-features)

Passages are distributed among the selected readable documents subject to documented [scan limits](workspace-search.md). Ranking deduplicates overlapping passages from the same source locator. If one grapheme cluster exceeds the 800-code-point passage limit, ranking skips that cluster and reports `coverage.rankingTruncated`. Neither provider reads attachment contents or stores the text, query, or embeddings on disk.
