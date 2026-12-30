import { createProviderCloudsAtom } from "@t3tools/client-runtime/provider-clouds";

import { environmentPresentations } from "./presentation";
import { providersByEnvironmentIgnoringCheckedAtAtom } from "./server";

export const providerCloudsAtom = createProviderCloudsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  providersByEnvironmentAtom: providersByEnvironmentIgnoringCheckedAtAtom,
});
