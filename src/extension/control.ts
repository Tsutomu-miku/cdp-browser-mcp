import { z } from "zod";
import { headerDomainsSchema, headerSchema } from "../config.js";
import type { NativeChannel } from "./native-channel.js";

const custom = headerSchema.refine((headers) => {
  const keys = Object.keys(headers).map((key) => key.toLowerCase());
  return (
    keys.length > 0 &&
    new Set(keys).size === keys.length &&
    !keys.some((key) =>
      /^(sec-|proxy-|transfer-encoding$|upgrade$|keep-alive$|trailer$|te$|__proto__$)/.test(
        key,
      ),
    )
  );
}, "Provide distinct custom header names without restricted or hop-by-hop fields");

export const headerOptions = z
  .object({
    pageId: z.number().int().positive(),
    domains: headerDomainsSchema.min(1),
    headers: custom,
  })
  .strict();

export type Rule = Omit<z.infer<typeof headerOptions>, "pageId"> & {
  label: string;
};
const ack = z.object({
  kind: z.literal("ack"),
  id: z.number().int(),
  error: z.string().optional(),
});

/** Native control operations finish only when Chrome confirms the change. */
export class ExtensionControl {
  private nextId = 0;
  private pending = new Map<
    number,
    { resolve: () => void; reject: (e: Error) => void }
  >();
  constructor(private readonly channel: Pick<NativeChannel, "send">) {}
  receive(value: unknown) {
    const result = ack.safeParse(value);
    if (!result.success) return false;
    const { id, error } = result.data;
    const pending = this.pending.get(id);
    if (error !== undefined) pending?.reject(Error(error));
    else pending?.resolve();
    return true;
  }
  async send(
    command:
      | { kind: "reset" }
      | { kind: "headers"; sessionId: string; rule?: Rule },
  ) {
    const id = ++this.nextId;
    let timer: NodeJS.Timeout | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        timer = setTimeout(
          () =>
            reject(
              Error(
                "Extension control acknowledgement timed out. Verify that the native host and unpacked extension are from the same release, then reload the extension in chrome://extensions.",
              ),
            ),
          5000,
        );
        this.channel.send({ ...command, id });
      });
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }
  close() {
    for (const pending of this.pending.values())
      pending.reject(Error("Native extension disconnected"));
  }
}
