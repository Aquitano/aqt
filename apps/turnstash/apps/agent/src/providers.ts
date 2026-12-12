import type { Normalizer, ProviderId, SourceProvider } from "@aqt/turnstash-core";
import { Context, Layer } from "effect";

export interface ProvidersShape {
  readonly sources: ReadonlyArray<SourceProvider>;
  readonly normalizers: Readonly<Record<ProviderId, Normalizer>>;
}

export class Providers extends Context.Service<Providers, ProvidersShape>()(
  "@turnstash/Providers",
) {}

export const providersLayer = (
  sources: ReadonlyArray<SourceProvider>,
  normalizers: Readonly<Record<ProviderId, Normalizer>>,
) => Layer.succeed(Providers, { sources, normalizers });
