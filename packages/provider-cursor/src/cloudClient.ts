import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { CursorCloudSettings } from "./cloudSettings.ts";

export const cursorCloudClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("cursorCloud"),
  label: "Cursor Cloud",
  needsProgram: false,
  settingsSchema: CursorCloudSettings,
  signInKey: {
    name: "CURSOR_API_KEY",
    label: "API key",
    description: "Optional. Cursor Cloud uses the Grok Build sign-in without it.",
    placeholder: "Paste API key",
    action: "Use API key",
    choice: "Sign in, or use an API key.",
  },
  icon: {
    // The Grok Build cube, cut out of a cloud.
    viewBox: "0 0 640 448",
    fill: { light: "#0F0F0F", dark: "#F5F5F5" },
    paths: [
      {
        d: "M152 448C68 448 0 380 0 296c0-74 53-136 123-149C146 64 222 0 313 0c96 0 177 71 191 163 76 10 136 74 136 153 0 73-59 132-132 132ZM445.46 159.57L326.17 90.7c-3.83-2.21-8.56-2.21-12.39 0L194.5 159.57c-3.22 1.86-5.21 5.3-5.21 9.02v138.87c0 3.72 1.99 7.16 5.21 9.02l119.29 68.87c3.83 2.21 8.56 2.21 12.39 0l119.29-68.87c3.22-1.86 5.21-5.3 5.21-9.02v-138.87c0-3.72-1.99-7.16-5.21-9.02h-0.01ZM437.96 174.15l-115.15 199.45c-0.78 1.34-2.83 0.8-2.83-0.76v-130.6c0-2.61-1.39-5.02-3.66-6.33L203.22 170.62c-1.34-0.78-0.8-2.83 0.76-2.83h230.31c3.27 0 5.31 3.54 3.68 6.38h-0.01Z",
        fillRule: "evenodd",
      },
    ],
  },
});
