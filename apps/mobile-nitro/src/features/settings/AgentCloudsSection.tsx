import { useAtomValue } from "@effect/atom-react";
import {
  cloudNeedsAttention,
  createProviderCloudsAtom,
  providerCloudRowDetail,
  providerCloudStateText,
  worstCloudReach,
} from "@t3tools/client-runtime/provider-clouds";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { MenuChevron, MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { toneColor } from "./EnvironmentHeader.tsx";

const providerCloudsAtom = createProviderCloudsAtom(environmentPresentations);

/** apps/mobile's AgentCloudsSection: a row opens that provider's own page on one server. */
export function AgentCloudsSection() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const clouds = useAtomValue(providerCloudsAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  if (clouds.length === 0) return null;
  const labelOf = (id: EnvironmentId) => presentations.get(id)?.entry.target.label ?? "";
  return (
    <GroupedSection separated title={m(msg("Agent clouds"))}>
      {clouds.map((cloud) => {
        const { id, instanceId, reach } = cloud;
        const worst = worstCloudReach(reach);
        const subtitle = providerCloudRowDetail(cloud, labelOf, m);
        const content = {
          leading: <ProviderIcon driver={cloud.driver} iconUrl={cloud.iconUrl} size={22} />,
          title: cloud.label,
          subtitle,
          subtitleLines: 0,
          ...(worst !== undefined && cloudNeedsAttention(worst.state)
            ? { subtitleColor: toneColor(theme, "warning") }
            : {}),
        };
        const open = (environmentId: EnvironmentId) =>
          navigation.push("Provider", { environmentId, instanceId });
        const [only, ...others] = reach;
        if (only !== undefined && others.length === 0) {
          return (
            <GroupedRow key={id} {...content} chevron onPress={() => open(only.environmentId)} />
          );
        }
        return (
          <View key={id}>
            <GroupedRow {...content} accessory={<MenuChevron />} />
            <MenuOverlay
              accessibilityTitle={`${cloud.label}, ${subtitle}`}
              items={reach.map(({ environmentId, state }) => ({
                id: environmentId,
                title: labelOf(environmentId),
                subtitle: providerCloudStateText(state, m),
                group: "",
                on: false,
              }))}
              onSelect={(chosen) => {
                const picked = reach.find(({ environmentId }) => environmentId === chosen);
                if (picked !== undefined) open(picked.environmentId);
              }}
            />
          </View>
        );
      })}
    </GroupedSection>
  );
}
