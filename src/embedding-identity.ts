import { TransformersProvider, type EmbeddingProvider } from '@nacho-labs/nachos-embeddings';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { Config } from './config.js';
import type { EmbeddingIdentity } from './store-compatibility.js';

// Exact installed engine version covers model-profile/layer-norm algorithm changes,
// not just caller overrides. Deliberately conservative across engine upgrades.
const embeddingEntry = import.meta.resolve('@nacho-labs/nachos-embeddings');
export const EMBEDDING_ENGINE = `nachos-embeddings/${JSON.parse(readFileSync(new URL('../package.json', embeddingEntry), 'utf8')).version}`;
// Resolve from the actual embeddings installation, including nested dependencies
// in a packed consumer, rather than assuming the app has hoisted dependencies.
const transformersEntry = pathToFileURL(createRequire(embeddingEntry).resolve('@huggingface/transformers'));
const transformersVersion: string = JSON.parse(
  readFileSync(new URL('../package.json', transformersEntry), 'utf8'),
).version;

export function transformersIdentity(provider: TransformersProvider): EmbeddingIdentity {
  const c = provider.getConfig();
  return {
    engine: EMBEDDING_ENGINE,
    provider: provider.name,
    model: provider.getModelId(),
    settings: {
      transformersVersion,
      model: c.model,
      pooling: c.pooling,
      queryPrefix: c.queryPrefix,
      documentPrefix: c.documentPrefix,
      normalize: c.normalize,
      dtype: c.dtype ?? null,
      maxLength: c.maxLength ?? null,
    },
  };
}

/** Construction only; no downloads, credential resolution or AWS requests here. */
export async function createEmbeddingProvider(
  config: Config,
): Promise<{ provider: EmbeddingProvider; identity: EmbeddingIdentity }> {
  if (config.provider === 'transformers') {
    const provider = new TransformersProvider({
      model: config.model,
      ...(config.cacheDir ? { cacheDir: config.cacheDir } : {}),
    });
    return { provider, identity: transformersIdentity(provider) };
  }
  const { BedrockProvider } = await import('@nacho-labs/nachos-embeddings/bedrock');
  const provider = new BedrockProvider({
    region: config.bedrockRegion,
    modelId: config.bedrockModel,
    ...(config.bedrockProfile ? { credentials: { strategy: 'profile' as const, profile: config.bedrockProfile } } : {}),
    modelOptions: { dimensions: config.bedrockDimensions },
    progressLogging: config.verbose,
  });
  const c = provider.getConfig();
  return {
    provider,
    identity: {
      engine: EMBEDDING_ENGINE,
      provider: provider.name,
      model: provider.getModelId(),
      settings: { region: c.region, modelOptions: c.modelOptions ?? {} },
    },
  };
}
