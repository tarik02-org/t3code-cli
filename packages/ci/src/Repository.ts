import * as Config from "effect/Config";
import * as Schema from "effect/Schema";

/** A GitHub repository. */
export interface Repository {
  readonly owner: string;
  readonly name: string;
}

const OwnerAndName = Schema.String.check(Schema.isPattern(/^[^/]+\/[^/]+$/));

/** `GITHUB_REPOSITORY` (`owner/name`), which Actions sets in every job. */
export const config: Config.Config<Repository> = Config.schema(
  OwnerAndName,
  "GITHUB_REPOSITORY",
).pipe(
  Config.map((value) => {
    const [owner = "", name = ""] = value.split("/");
    return { owner, name };
  }),
);

/** The token the workflows have: `GH_TOKEN`, as `gh` reads it. */
export const token = Config.Redacted("GH_TOKEN");

/** The gateway image's package: `<repository>/gateway`, as `ghcr.io/<owner>/<repository>/gateway`. */
export const gatewayPackage = (repository: Repository): string => `${repository.name}/gateway`;
