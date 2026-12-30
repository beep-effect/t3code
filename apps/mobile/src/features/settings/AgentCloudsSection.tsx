import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  cloudNeedsAttention,
  createProviderCloudsAtom,
  providerCloudRowDetail,
  providerCloudStateText,
  worstCloudReach,
} from "@t3tools/client-runtime/provider-clouds";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { Pressable } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { environmentPresentations } from "../../state/presentation";
import { SettingsSection } from "./components/SettingsSection";
import { pushSettingsPage } from "./settings-navigation";

const providerCloudsAtom = createProviderCloudsAtom(environmentPresentations);

/**
 * The subscriptions whose agents run in a vendor's cloud. A row opens that provider's own page,
 * on the server picked from a menu when several offer it.
 */
export function AgentCloudsSection() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const clouds = useAtomValue(providerCloudsAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  if (clouds.length === 0) return null;
  const labelOf = (id: EnvironmentId) => presentations.get(id)?.entry.target.label ?? "";
  return (
    <SettingsSection separated title={gt`Agent clouds`}>
      {clouds.map((cloud) => {
        const { id, instanceId, reach } = cloud;
        const worst = worstCloudReach(reach);
        const description = providerCloudRowDetail(cloud, labelOf, m);
        const content = {
          leading: <ProviderIcon provider={cloud.driver} iconUrl={cloud.iconUrl} size={22} />,
          label: cloud.label,
          description,
          descriptionTone:
            worst !== undefined && cloudNeedsAttention(worst.state) ? "warning" : "muted",
        } as const;
        const open = (environmentId: EnvironmentId) =>
          pushSettingsPage(navigation, "SettingsProvider", { environmentId, instanceId });
        const [only, ...others] = reach;
        if (only !== undefined && others.length === 0) {
          return <ListRow key={id} {...content} onPress={() => open(only.environmentId)} />;
        }
        return (
          <Menu
            key={id}
            title={cloud.label}
            actions={reach.map(({ environmentId, state }) => ({
              id: environmentId,
              title: labelOf(environmentId),
              subtitle: providerCloudStateText(state, m),
            }))}
            onPressAction={({ nativeEvent }) => {
              const picked = reach.find(({ environmentId }) => environmentId === nativeEvent.event);
              if (picked !== undefined) open(picked.environmentId);
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${cloud.label}, ${description}`}
              className="bg-grouped-card active:opacity-60"
            >
              <ListRowLayout
                {...content}
                accessory={
                  <SymbolView
                    name="chevron.down"
                    size={14}
                    tintColorClassName="accent-chevron"
                    type="monochrome"
                  />
                }
              />
            </Pressable>
          </Menu>
        );
      })}
    </SettingsSection>
  );
}
