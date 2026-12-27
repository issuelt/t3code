import { Android, type HybridObject } from "nitro-core";

export * from "#nitro/T3ForkUpdates";

/** Over-the-air updates of the fork's Android app: newer JavaScript for the APK that is installed. */
@Android({ language: "kotlin", implementation: { className: "HybridT3ForkUpdates" } })
export declare class T3ForkUpdates extends HybridObject {
  public constructor();

  /**
   * Asks for a newer bundle and downloads it. Resolves to the version the next start runs, or
   * undefined when that is what runs now. Rejects when the server or the network fails.
   */
  check(): Promise<string | undefined>;

  /** The version of the downloaded bundle that runs now, or undefined on the APK's own. */
  runningVersion(): string | undefined;

  /** Keeps the running bundle. Without this call it is dropped and the APK's own starts again. */
  confirmStart(): void;

  /** Ends the app and opens it again, which starts the newest downloaded bundle. */
  restart(): void;
}
