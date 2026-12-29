export const HYBRID_SEARCH_OFFLINE = true;

export type HybridSearchDocument = {
  readonly id: string;
  readonly text: string;
  readonly title?: string;
  readonly path?: string;
  readonly kind?: string;
  readonly symbols?: readonly string[];
};

export type HybridSearchResult = {
  readonly id: string;
  readonly score: number;
  readonly bm25: number;
  readonly symbolBoost: number;
  readonly lexicalScore: number;
  readonly vectorScore?: number;
  readonly document: HybridSearchDocument;
};

export type HybridSearchOptions = {
  readonly limit?: number;
  readonly minScore?: number;
  readonly symbolWeight?: number;
  readonly k1?: number;
  readonly b?: number;
};

export type HybridEmbeddingHook = (
  texts: readonly string[],
) => Promise<readonly (readonly number[])[]>;

export type HybridVectorSearchOptions = HybridSearchOptions & {
  readonly queryVector?: readonly number[];
  readonly documentVectors?: Readonly<Record<string, readonly number[]>>;
  readonly embed?: HybridEmbeddingHook;
  readonly vectorWeight?: number;
};

const DEFAULT_LIMIT = 10;
const DEFAULT_SYMBOL_WEIGHT = 1.5;
const DEFAULT_K1 = 1.2;
const DEFAULT_B = 0.75;
const DEFAULT_VECTOR_WEIGHT = 0.35;

type ResolvedLexicalOptions = {
  readonly limit: number;
  readonly minScore: number;
  readonly symbolWeight: number;
  readonly k1: number;
  readonly b: number;
};

type IndexedDocument = {
  readonly doc: HybridSearchDocument;
  readonly termFrequencies: ReadonlyMap<string, number>;
  readonly length: number;
  readonly symbolTokens: ReadonlySet<string>;
  readonly compactSymbols: ReadonlySet<string>;
};

type ScoredDocument = {
  readonly entry: IndexedDocument;
  readonly bm25: number;
  readonly symbolBoost: number;
  readonly lexicalScore: number;
};

export function tokenizeSearchText(input: string): string[] {
  if (typeof input !== "string") return [];
  const separated = input
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  return separated.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

function uniqueTokens(tokens: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const token of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    unique.push(token);
  }
  return unique;
}

function normalizeIdentifier(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function resolveLexicalOptions(options: HybridSearchOptions): ResolvedLexicalOptions {
  const limit = options.limit ?? DEFAULT_LIMIT;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1)
    throw new Error("Hybrid search limit must be a positive integer.");
  const minScore = options.minScore ?? 0;
  if (typeof minScore !== "number" || !Number.isFinite(minScore) || minScore < 0)
    throw new Error("Hybrid search minScore must be a nonnegative finite number.");
  const symbolWeight = options.symbolWeight ?? DEFAULT_SYMBOL_WEIGHT;
  if (typeof symbolWeight !== "number" || !Number.isFinite(symbolWeight) || symbolWeight < 0)
    throw new Error("Hybrid search symbolWeight must be a nonnegative finite number.");
  const k1 = options.k1 ?? DEFAULT_K1;
  if (typeof k1 !== "number" || !Number.isFinite(k1) || k1 <= 0)
    throw new Error("Hybrid search k1 must be a positive finite number.");
  const b = options.b ?? DEFAULT_B;
  if (typeof b !== "number" || !Number.isFinite(b) || b < 0 || b > 1)
    throw new Error("Hybrid search b must be between 0 and 1.");
  return { limit, minScore, symbolWeight, k1, b };
}

function assertVector(value: unknown, label: string): readonly number[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((item) => typeof item !== "number" || !Number.isFinite(item))
  )
    throw new Error(`${label} must be a non-empty array of finite numbers.`);
  return value;
}

/** Cosine similarity of two numeric vectors; mismatched or zero vectors score 0. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index++) {
    const left = a[index];
    const right = b[index];
    if (!Number.isFinite(left) || !Number.isFinite(right)) return 0;
    dot += left * right;
    normA += left * left;
    normB += right * right;
  }
  if (normA === 0 || normB === 0) return 0;
  const similarity = dot / Math.sqrt(normA * normB);
  return Math.max(-1, Math.min(1, similarity));
}

/**
 * Client-side BM25 + symbol boost ranker with an optional BYOK vector embedding/
 * cosine-similarity hook. The module performs zero network calls on its own.
 */
export class HybridSearchIndex {
  readonly #docs: IndexedDocument[];
  readonly #documentFrequency = new Map<string, number>();
  readonly #averageLength: number;
  readonly #embeddedVectors = new Map<string, readonly number[]>();

  constructor(documents: readonly HybridSearchDocument[]) {
    if (!Array.isArray(documents)) throw new Error("Search documents must be an array.");
    const seen = new Set<string>();
    const docs: IndexedDocument[] = [];
    let totalLength = 0;
    for (const raw of documents) {
      if (!raw || typeof raw !== "object") throw new Error("Invalid search document.");
      const id = raw.id;
      if (typeof id !== "string" || !id || id !== id.trim())
        throw new Error(
          "Search document ids must be non-empty strings without surrounding whitespace.",
        );
      if (seen.has(id)) throw new Error(`Duplicate search document id: ${id}`);
      seen.add(id);
      if (typeof raw.text !== "string")
        throw new Error(`Search document "${id}" requires a text field.`);
      if (raw.title !== undefined && typeof raw.title !== "string")
        throw new Error(`Search document "${id}" title must be a string.`);
      if (raw.path !== undefined && typeof raw.path !== "string")
        throw new Error(`Search document "${id}" path must be a string.`);
      if (raw.kind !== undefined && typeof raw.kind !== "string")
        throw new Error(`Search document "${id}" kind must be a string.`);
      if (
        raw.symbols !== undefined &&
        (!Array.isArray(raw.symbols) ||
          raw.symbols.some((symbol: unknown) => typeof symbol !== "string"))
      )
        throw new Error(`Search document "${id}" symbols must be an array of strings.`);
      const symbols = raw.symbols ?? [];
      const tokens = tokenizeSearchText(`${raw.title ?? ""}\n${raw.text}`);
      const termFrequencies = new Map<string, number>();
      for (const token of tokens) termFrequencies.set(token, (termFrequencies.get(token) ?? 0) + 1);
      for (const token of termFrequencies.keys())
        this.#documentFrequency.set(token, (this.#documentFrequency.get(token) ?? 0) + 1);
      const symbolTokens = new Set<string>();
      const compactSymbols = new Set<string>();
      for (const symbol of symbols) {
        const compact = normalizeIdentifier(symbol);
        if (compact) compactSymbols.add(compact);
        for (const token of tokenizeSearchText(symbol)) symbolTokens.add(token);
      }
      const doc: HybridSearchDocument = {
        ...raw,
        ...(raw.symbols !== undefined ? { symbols: [...raw.symbols] } : {}),
      };
      docs.push({
        doc,
        termFrequencies,
        length: tokens.length,
        symbolTokens,
        compactSymbols,
      });
      totalLength += tokens.length;
    }
    this.#docs = docs;
    this.#averageLength = docs.length > 0 ? totalLength / docs.length : 0;
  }

  get size(): number {
    return this.#docs.length;
  }

  #computeLexical(
    query: string,
    options: HybridSearchOptions,
  ): { rows: ScoredDocument[]; resolved: ResolvedLexicalOptions } | undefined {
    if (typeof query !== "string") throw new Error("Search query must be a string.");
    const queryTokens = uniqueTokens(tokenizeSearchText(query));
    if (!queryTokens.length) return undefined;
    const resolved = resolveLexicalOptions(options);
    const documentCount = this.#docs.length;
    const averageLength = this.#averageLength > 0 ? this.#averageLength : 1;
    const compactQuery = normalizeIdentifier(query);
    const rows: ScoredDocument[] = [];
    for (const entry of this.#docs) {
      let bm25 = 0;
      for (const token of queryTokens) {
        const frequency = entry.termFrequencies.get(token);
        if (!frequency) continue;
        const documentFrequency = this.#documentFrequency.get(token) ?? 0;
        const idf = Math.log(
          1 + (documentCount - documentFrequency + 0.5) / (documentFrequency + 0.5),
        );
        const denominator =
          frequency + resolved.k1 * (1 - resolved.b + (resolved.b * entry.length) / averageLength);
        bm25 += idf * ((frequency * (resolved.k1 + 1)) / denominator);
      }
      let matchedTokens = 0;
      for (const token of queryTokens) if (entry.symbolTokens.has(token)) matchedTokens += 1;
      let symbolBoost = resolved.symbolWeight * (matchedTokens / queryTokens.length);
      if (compactQuery && entry.compactSymbols.has(compactQuery))
        symbolBoost += resolved.symbolWeight * 0.5;
      rows.push({ entry, bm25, symbolBoost, lexicalScore: bm25 + symbolBoost });
    }
    return { rows, resolved };
  }

  #formatLexical(
    rows: readonly ScoredDocument[],
    resolved: ResolvedLexicalOptions,
  ): HybridSearchResult[] {
    return rows
      .filter((row) => row.lexicalScore > 0 && row.lexicalScore >= resolved.minScore)
      .sort(
        (left, right) =>
          right.lexicalScore - left.lexicalScore ||
          left.entry.doc.id.localeCompare(right.entry.doc.id),
      )
      .slice(0, resolved.limit)
      .map((row) => ({
        id: row.entry.doc.id,
        score: row.lexicalScore,
        bm25: row.bm25,
        symbolBoost: row.symbolBoost,
        lexicalScore: row.lexicalScore,
        document: row.entry.doc,
      }));
  }

  search(query: string, options: HybridSearchOptions = {}): HybridSearchResult[] {
    const computed = this.#computeLexical(query, options);
    if (!computed) return [];
    return this.#formatLexical(computed.rows, computed.resolved);
  }

  async searchWithVectors(
    query: string,
    options: HybridVectorSearchOptions = {},
  ): Promise<HybridSearchResult[]> {
    const computed = this.#computeLexical(query, options);
    if (!computed) return [];
    const { rows, resolved } = computed;
    const weight = options.vectorWeight ?? DEFAULT_VECTOR_WEIGHT;
    if (typeof weight !== "number" || !Number.isFinite(weight) || weight < 0 || weight > 1)
      throw new Error("Hybrid search vectorWeight must be between 0 and 1.");
    const hasVectorInput =
      options.queryVector !== undefined ||
      options.documentVectors !== undefined ||
      options.embed !== undefined;
    if (!hasVectorInput || weight === 0) return this.#formatLexical(rows, resolved);

    let queryVector =
      options.queryVector === undefined
        ? undefined
        : assertVector(options.queryVector, "queryVector");
    const vectors = new Map<string, readonly number[]>();
    if (options.documentVectors) {
      for (const [id, vector] of Object.entries(options.documentVectors))
        vectors.set(id, assertVector(vector, `documentVectors[${id}]`));
    }
    for (const [id, vector] of this.#embeddedVectors) {
      if (!vectors.has(id)) vectors.set(id, vector);
    }
    if (options.embed) {
      const missingDocs = rows.filter((row) => !vectors.has(row.entry.doc.id));
      if (!queryVector || missingDocs.length > 0) {
        const texts: string[] = [];
        if (!queryVector) texts.push(query);
        for (const row of missingDocs)
          texts.push(`${row.entry.doc.title ?? ""}\n${row.entry.doc.text}`.trim());
        if (texts.length > 0) {
          const embedded = await options.embed(texts);
          if (!Array.isArray(embedded) || embedded.length !== texts.length)
            throw new Error("Embedding hook returned an unexpected number of vectors.");
          let cursor = 0;
          if (!queryVector) {
            queryVector = assertVector(embedded[cursor], "query embedding");
            cursor += 1;
          }
          for (const row of missingDocs) {
            const vector = assertVector(embedded[cursor], `document embedding ${row.entry.doc.id}`);
            cursor += 1;
            this.#embeddedVectors.set(row.entry.doc.id, vector);
            vectors.set(row.entry.doc.id, vector);
          }
        }
      }
    }
    if (!queryVector) return this.#formatLexical(rows, resolved);

    let maxLexical = 0;
    for (const row of rows) if (row.lexicalScore > maxLexical) maxLexical = row.lexicalScore;
    return rows
      .map((row) => {
        const documentVector = vectors.get(row.entry.doc.id);
        const vectorScore =
          documentVector === undefined ? 0 : cosineSimilarity(queryVector, documentVector);
        const normalizedLexical = maxLexical > 0 ? row.lexicalScore / maxLexical : 0;
        const clampedCosine = Math.max(0, Math.min(1, vectorScore));
        const score = (1 - weight) * normalizedLexical + weight * clampedCosine;
        return { row, score, vectorScore };
      })
      .filter(({ row, score }) => score > 0 && score >= resolved.minScore && row.lexicalScore >= 0)
      .sort(
        (left, right) =>
          right.score - left.score ||
          right.row.lexicalScore - left.row.lexicalScore ||
          left.row.entry.doc.id.localeCompare(right.row.entry.doc.id),
      )
      .slice(0, resolved.limit)
      .map(({ row, score, vectorScore }) => ({
        id: row.entry.doc.id,
        score,
        bm25: row.bm25,
        symbolBoost: row.symbolBoost,
        lexicalScore: row.lexicalScore,
        vectorScore,
        document: row.entry.doc,
      }));
  }
}

export function hybridSearch(
  documents: readonly HybridSearchDocument[],
  query: string,
  options?: HybridSearchOptions,
): HybridSearchResult[] {
  return new HybridSearchIndex(documents).search(query, options);
}

export function hybridSearchWithVectors(
  documents: readonly HybridSearchDocument[],
  query: string,
  options?: HybridVectorSearchOptions,
): Promise<HybridSearchResult[]> {
  return new HybridSearchIndex(documents).searchWithVectors(query, options);
}
