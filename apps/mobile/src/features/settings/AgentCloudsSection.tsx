import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  cloudNeedsAttention,
  createProviderCloudsAtom,
  type ProviderCloud,
  providerCloudRowText,
  worstCloudReach,
} from "@t3tools/client-runtime/provider-clouds";
import { providerCellKey } from "@t3tools/client-runtime/providers-matrix";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { ListRow } from "../../components/ui/ListRow";
import { environmentPresentations } from "../../state/presentation";
import { SettingsSection } from "./components/SettingsSection";
import { pushSettingsPage } from "./settings-navigation";

const providerCloudsAtom = createProviderCloudsAtom(environmentPresentations);

/** The subscriptions whose agents run in a vendor's cloud. A row opens that provider's own page. */
export function AgentCloudsSection() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const clouds = useAtomValue(providerCloudsAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  if (clouds.length === 0) return null;
  const labelOf = (id: EnvironmentId) => presentations.get(id)?.entry.target.label ?? "";
  const open = ({ instanceId, reach }: ProviderCloud) => {
    const [only, ...others] = reach;
    if (only !== undefined && others.length === 0) {
      pushSettingsPage(navigation, "SettingsProvider", {
        environmentId: only.environmentId,
        instanceId,
      });
    } else {
      pushSettingsPage(navigation, "SettingsProviderEnvironments", {
        accountKeys: reach.map(({ environmentId }) => providerCellKey(environmentId, instanceId)),
      });
    }
  };
  return (
    <SettingsSection separated title={gt`Agent clouds`}>
      {clouds.map((cloud) => {
        const worst = worstCloudReach(cloud.reach);
        return (
          <ListRow
            key={cloud.id}
            leading={<ProviderIcon provider={cloud.driver} iconUrl={cloud.iconUrl} size={22} />}
            label={cloud.label}
            description={providerCloudRowText(cloud.reach, labelOf, m)}
            descriptionTone={
              worst !== undefined && cloudNeedsAttention(worst.state) ? "warning" : "muted"
            }
            onPress={() => open(cloud)}
          />
        );
      })}
    </SettingsSection>
  );
}
