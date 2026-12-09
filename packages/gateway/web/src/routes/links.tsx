import { createFileRoute } from "@tanstack/react-router";

import { LinksPage } from "../features/links/links-page.tsx";

export const Route = createFileRoute("/links")({
  component: LinksPage,
});
