/**
 * Embedding service — wraps @xenova/transformers (all-MiniLM-L6-v2, 384-dim).
 *
 * The model is downloaded on first use (~25 MB) and cached locally.
 * Subsequent calls are fast (~50 ms) since the model stays loaded.
 */

let pipelinePromise = null;

function getPipeline() {
  if (!pipelinePromise) {
    pipelinePromise = (async () => {
      const { pipeline, env } = await import("@xenova/transformers");
      // Suppress verbose download logs in production
      env.allowLocalModels = false;
      const pipe = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2");
      console.log("[embedding] all-MiniLM-L6-v2 ready");
      return pipe;
    })();
  }
  return pipelinePromise;
}

/**
 * Returns a 384-element normalized float array for the given text.
 * Throws on failure — callers should wrap in try/catch.
 */
export async function embed(text) {
  const pipe = await getPipeline();
  const output = await pipe(String(text), { pooling: "mean", normalize: true });
  return Array.from(output.data);
}

/**
 * Cosine similarity between two equal-length float arrays.
 * Returns 0 if either vector is zero.
 */
export function cosineSimilarity(a, b) {
  let dot = 0, na = 0, nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}
