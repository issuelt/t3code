import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { getCloudSpeechKeys, getSpeechSynthesisModels } from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SpeechSynthesisProvider } from "@t3tools/contracts/readAloud";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentSession } from "./server.ts";

/** The read-aloud environment's connection, or null while it has none. */
export const readAloudConnectionAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get): PreparedConnection | null =>
    environmentId === null
      ? null
      : Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(environmentId))),
  ),
);

/** A provider's models and voices on an environment, and which hosted providers have a key there. */
const catalogFamily = Atom.family((key: string) => {
  const [environmentId, provider] = JSON.parse(key) as [
    EnvironmentId | null,
    SpeechSynthesisProvider,
  ];
  return connectionAtomRuntime
    .atom((get) => {
      const prepared = get(readAloudConnectionAtom(environmentId));
      if (prepared === null) return Effect.succeed(null);
      return Effect.all(
        {
          catalog: getSpeechSynthesisModels(prepared, provider),
          keys:
            provider === "local"
              ? Effect.succeed(null)
              : getCloudSpeechKeys(prepared).pipe(Effect.orElseSucceed(() => null)),
        },
        { concurrency: "unbounded" },
      );
    })
    .pipe(Atom.withLabel(`nitro:read-aloud-catalog:${key}`));
});

/** Holds null without an environment. */
export const readAloudCatalogAtom = (
  environmentId: EnvironmentId | null,
  provider: SpeechSynthesisProvider,
) => catalogFamily(JSON.stringify([environmentId, provider]));
