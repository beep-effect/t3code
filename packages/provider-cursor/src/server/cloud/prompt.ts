import * as NodeBuffer from "node:buffer";

import type { ProviderAdapterTurnMessage } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { isProviderNativeImageAttachment } from "@t3tools/provider-core/server/attachmentPrompt";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import type { CursorCloudPrompt } from "./CursorCloudClient.ts";
import { CursorCloudError } from "./errors.ts";

const MAX_INLINE_TEXT_BYTES = 256 * 1024;

const refuse = (message: string, cause?: unknown) =>
  new CursorCloudError({
    reason: "invalid_request",
    message,
    ...(cause === undefined ? {} : { cause }),
  });

function fenced(content: string): string {
  const longest = (content.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2);
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${content}${content.endsWith("\n") ? "" : "\n"}${fence}`;
}

/** The cloud agent cannot open a path on this machine, so files travel inside the message. */
export const makeCursorCloudMessage = Effect.fn("CursorCloud.makeMessage")(function* (
  message: Pick<ProviderAdapterTurnMessage, "text" | "attachments">,
): Effect.fn.Return<
  Pick<CursorCloudPrompt, "text" | "images">,
  CursorCloudError,
  FileSystem.FileSystem | ProviderHost.ProviderHost
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const host = yield* ProviderHost.ProviderHost;
  const images: Array<CursorCloudPrompt["images"][number]> = [];
  const texts = message.text.trim().length === 0 ? [] : [message.text];
  let inlineBytes = 0;

  for (const attachment of message.attachments) {
    const path = host.resolveAttachmentPath(attachment);
    const read = (from: string | null) =>
      from === null
        ? Effect.fail(refuse(`T3 Code can no longer find the attached file "${attachment.name}".`))
        : fileSystem
            .readFile(from)
            .pipe(
              Effect.mapError((cause) =>
                refuse(`T3 Code could not read the attached file "${attachment.name}".`, cause),
              ),
            );
    if (isProviderNativeImageAttachment(attachment)) {
      const bytes = yield* read(path);
      images.push({
        data: NodeBuffer.Buffer.from(bytes).toString("base64"),
        mimeType: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
      });
      continue;
    }
    const extracted =
      path === null ? undefined : yield* host.resolveExtractedTextPath?.(path) ?? Effect.void;
    const bytes = yield* read(extracted ?? path);
    if (!NodeBuffer.isUtf8(bytes) || bytes.includes(0)) {
      return yield* refuse(
        `Cursor Cloud cannot take "${attachment.name}". Attach images or text files, or push the file to the repository.`,
      );
    }
    inlineBytes += bytes.byteLength;
    if (inlineBytes > MAX_INLINE_TEXT_BYTES) {
      return yield* refuse(
        `"${attachment.name}" is too large for Cursor Cloud, which takes up to ${MAX_INLINE_TEXT_BYTES / 1024} KB of attached text. Push the file to the repository instead.`,
      );
    }
    texts.push(
      `Attached file "${attachment.name}":\n${fenced(NodeBuffer.Buffer.from(bytes).toString("utf8"))}`,
    );
  }
  if (texts.length === 0 && images.length > 0) texts.push("See the attached images.");
  return { text: texts.join("\n\n"), images };
});
