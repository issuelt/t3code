import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { useGT } from "gt-react";
import { useState } from "react";

import { providerLoginEnvironment } from "../../state/providerLogin";
import { Button } from "../ui/button";
import { ProviderLoginDialog } from "./ProviderLoginDialog";
import { SettingsRow } from "./settingsLayout";

/** Runs the provider's own login command in a terminal dialog. */
export function ProviderLoginRow({
  environmentId,
  instanceId,
  driver,
  providerName,
  isAuthenticated,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderInstanceConfig["driver"];
  readonly providerName: string;
  readonly isAuthenticated: boolean;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const [isOpen, setIsOpen] = useState(false);
  const canManageLogin = useAtomValue(providerLoginEnvironment.write.permissionAtom(environmentId));
  if (driver !== "codex" && driver !== "claudeAgent") return null;
  const label = isAuthenticated ? gt`Re-authenticate` : gt`Log in`;
  return (
    <>
      <SettingsRow
        title={label}
        control={
          <Button
            size="xs"
            variant="outline"
            disabled={readOnly || !canManageLogin}
            onClick={() => setIsOpen(true)}
          >
            {label}
          </Button>
        }
      />
      <ProviderLoginDialog
        open={isOpen}
        onOpenChange={setIsOpen}
        environmentId={environmentId}
        instanceId={instanceId}
        providerName={providerName}
        isAuthenticated={isAuthenticated}
      />
    </>
  );
}
