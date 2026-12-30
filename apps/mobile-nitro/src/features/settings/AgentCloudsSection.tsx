import { useAtomValue } from "@effect/atom-react";
import {
  cloudNeedsAttention,
  createProviderCloudsAtom,
  type ProviderCloud,
  providerCloudRowText,
  worstCloudReach,
} from "@t3tools/client-runtime/provider-clouds";
import { providerCellKey } from "@t3tools/client-runtime/providers-matrix";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { toneColor } from "./EnvironmentHeader.tsx";

const providerCloudsAtom = createProviderCloudsAtom(environmentPresentations);

/** apps/mobile's AgentCloudsSection: a row opens that provider's own page. */
export function AgentCloudsSection() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const clouds = useAtomValue(providerCloudsAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  if (clouds.length === 0) return null;
  const labelOf = (id: EnvironmentId) => presentations.get(id)?.entry.target.label ?? "";
  const open = ({ instanceId, reach }: ProviderCloud) => {
    const [only, ...others] = reach;
    if (only !== undefined && others.length === 0) {
      navigation.push("Provider", { environmentId: only.environmentId, instanceId });
    } else {
      navigation.push("ProviderEnvironments", {
        accountKeys: reach.map(({ environmentId }) => providerCellKey(environmentId, instanceId)),
      });
    }
  };
  return (
    <GroupedSection separated title={m(msg("Agent clouds"))}>
      {clouds.map((cloud) => {
        const worst = worstCloudReach(cloud.reach);
        return (
          <GroupedRow
            key={cloud.id}
            leading={<ProviderIcon driver={cloud.driver} iconUrl={cloud.iconUrl} size={22} />}
            title={cloud.label}
            subtitle={providerCloudRowText(cloud.reach, labelOf, m)}
            subtitleLines={0}
            {...(worst !== undefined && cloudNeedsAttention(worst.state)
              ? { subtitleColor: toneColor(theme, "warning") }
              : {})}
            chevron
            onPress={() => open(cloud)}
          />
        );
      })}
    </GroupedSection>
  );
}
