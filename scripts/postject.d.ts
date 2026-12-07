// postject ships no types; this covers the one call scripts/build-sea.ts makes.
declare module "postject" {
  export function inject(
    filename: string,
    resourceName: string,
    resourceData: Uint8Array,
    options?: {
      readonly sentinelFuse?: string;
      readonly machoSegmentName?: string;
      readonly overwrite?: boolean;
    },
  ): Promise<void>;
}
